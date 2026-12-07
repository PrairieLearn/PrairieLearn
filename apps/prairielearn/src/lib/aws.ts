import { once } from 'node:events';
import { type Readable } from 'node:stream';
import { buffer as streamToBuffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import * as path from 'path';

import { NoSuchKey, S3, S3ServiceException } from '@aws-sdk/client-s3';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { Upload } from '@aws-sdk/lib-storage';
import debugfn from 'debug';
import { Disk } from 'flydrive';
import { S3Driver } from 'flydrive/drivers/s3';
import fs from 'fs-extra';

import { makeAwsConfigProvider } from '@prairielearn/aws';
import { logger } from '@prairielearn/logger';

import { config } from './config.js';
import { makeLocalStorageDisk } from './storage-disk.js';

const debug = debugfn('prairielearn:aws');

const awsConfigProvider = makeAwsConfigProvider({
  credentials: fromNodeProviderChain(),
  getClientConfig: () => ({
    region: config.awsRegion,
    ...config.awsServiceGlobalOptions,
  }),
  getS3ClientConfig: () => ({}),
});

export const makeS3ClientConfig = awsConfigProvider.makeS3ClientConfig;

export const makeAwsClientConfig = awsConfigProvider.makeAwsClientConfig;

export function makeStorageDisk(bucket: string): Disk {
  if (!config.runningInEc2) return makeLocalStorageDisk(bucket);
  return new Disk(
    new S3Driver({
      ...makeS3ClientConfig({ maxAttempts: 3 }),
      bucket,
      visibility: 'private',
      supportsACL: false,
    }),
  );
}

/**
 * Checks whether a storage error indicates a missing object.
 *
 * When `allowAmbiguousS3Errors` is enabled, this also accepts S3 404 and
 * AccessDenied errors. S3 can return AccessDenied for missing objects when
 * ListBucket is not permitted, but it can also indicate a permissions problem.
 */
export function isStorageObjectNotFound(
  error: unknown,
  { allowAmbiguousS3Errors = false }: { allowAmbiguousS3Errors?: boolean } = {},
): boolean {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return (
    cause instanceof NoSuchKey ||
    (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') ||
    (allowAmbiguousS3Errors &&
      cause instanceof S3ServiceException &&
      (cause.$metadata.httpStatusCode === 404 || cause.name === 'AccessDenied'))
  );
}

/**
 * Upload a local file or directory to S3.
 *
 * @param s3Bucket - The S3 bucket name.
 * @param s3Path - The S3 destination path.
 * @param localPath - The local source path.
 * @param isDirectory - Whether the upload source is a directory (defaults to false).
 * @param buffer - A file buffer if local source path falsy.
 */
export async function uploadToS3(
  s3Bucket: string,
  s3Path: string,
  localPath: string | null,
  isDirectory = false,
  buffer: Buffer | null = null,
): Promise<void> {
  let body: fs.ReadStream | string | Buffer;
  if (isDirectory) {
    body = '';
    s3Path += s3Path.endsWith('/') ? '' : '/';
  } else {
    if (localPath) {
      body = fs.createReadStream(localPath);
    } else if (buffer) {
      body = buffer;
    } else {
      throw new Error('must specify localPath or buffer');
    }
  }

  await uploadBodyToS3(s3Bucket, s3Path, body);
  if (config.runningInEc2) {
    if (localPath) {
      logger.verbose(`Uploaded localPath=${localPath} to s3://${s3Bucket}/${s3Path}`);
    } else {
      logger.verbose(`Uploaded buffer to s3://${s3Bucket}/${s3Path}`);
    }
  }
}

export async function uploadBodyToS3(
  bucket: string,
  key: string,
  body: Readable | string | Buffer,
): Promise<void> {
  if (!config.runningInEc2) {
    const disk = makeLocalStorageDisk(bucket);
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      await disk.put(key, body);
    } else {
      await disk.putStream(key, body);
    }
    return;
  }

  await new Upload({
    client: new S3(makeS3ClientConfig()),
    params: { Bucket: bucket, Key: key, Body: body },
  }).done();
}

/**
 * Download a file or directory from S3.
 *
 * @param s3Bucket - The S3 bucket name.
 * @param s3Path - The S3 source path.
 * @param localPath - The local target path.
 */
export async function downloadFromS3(s3Bucket: string, s3Path: string, localPath: string) {
  if (localPath.endsWith('/')) {
    debug(`downloadFromS3: bypassing S3 and creating directory localPath=${localPath}`);
    await fs.promises.mkdir(localPath, { recursive: true });
    return;
  }

  debug(`downloadFromS3: creating containing directory for file localPath=${localPath}`);
  await fs.promises.mkdir(path.dirname(localPath), { recursive: true });

  const s3Stream = await getFromS3(s3Bucket, s3Path, false);
  const fileStream = fs.createWriteStream(localPath);

  await pipeline(s3Stream, fileStream);
}

/**
 * Delete a file or directory from S3.
 *
 * @param s3Bucket - The S3 bucket name.
 * @param s3Path - The S3 target path.
 * @param isDirectory - Whether the deletion target is a directory (defaults to false).
 */
export async function deleteFromS3(s3Bucket: string, s3Path: string, isDirectory = false) {
  if (isDirectory) {
    s3Path += s3Path.endsWith('/') ? '' : '/';
  }

  if (!config.runningInEc2) {
    await makeLocalStorageDisk(s3Bucket).deleteAll(s3Path);
    debug(`Deleted local storage ${s3Bucket}/${s3Path}`);
    return;
  }

  const s3 = new S3(makeS3ClientConfig());
  await s3.deleteObject({
    Bucket: s3Bucket,
    Key: s3Path,
  });
  debug(`Deleted s3://${s3Bucket}/${s3Path}`);
}

export async function getFromS3(bucket: string, key: string, buffer: true): Promise<Buffer>;
export async function getFromS3(bucket: string, key: string, buffer: false): Promise<Readable>;
/**
 * Get a file from S3.
 *
 * @param bucket - S3 bucket name.
 * @param key - The S3 target path.
 * @param buffer - Defaults to true to return buffer.
 * @returns Buffer or ReadableStream type from S3 file contents.
 */
export async function getFromS3(
  bucket: string,
  key: string,
  buffer = true,
): Promise<Buffer | Readable> {
  const stream = await makeStorageDisk(bucket).getStream(key);
  // The filesystem driver returns before opening the file, so surface missing-file errors here.
  if (!config.runningInEc2) await once(stream, 'open');
  logger.verbose(`Fetched data from s3://${bucket}/${key}`);

  if (buffer) {
    return await streamToBuffer(stream);
  } else {
    return stream;
  }
}
