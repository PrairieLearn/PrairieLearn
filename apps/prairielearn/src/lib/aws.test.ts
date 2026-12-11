import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';

import { S3ServiceException } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';

import { withConfig } from '../tests/utils/config.js';

import {
  deleteFromS3,
  getFromS3,
  isStorageObjectNotFound,
  uploadBodyToS3,
  uploadToS3,
} from './aws.js';
import { REPOSITORY_ROOT_PATH } from './paths.js';
import { getStoredWorkspaceLogs } from './workspace-logs-storage.js';

describe('local Flydrive storage', () => {
  it('uploads, reads, and deletes objects', async () => {
    const bucket = `flydrive-test-${randomUUID()}`;
    const key = 'nested/object.txt';
    const contents = Buffer.from('test contents');

    try {
      await uploadToS3(bucket, key, null, false, contents);
      expect(await getFromS3(bucket, key, true)).toEqual(contents);

      await uploadBodyToS3(bucket, key, Readable.from(['stream contents']));
      expect((await getFromS3(bucket, key, true)).toString()).toBe('stream contents');

      await deleteFromS3(bucket, key);
      const missing = await getFromS3(bucket, key, true).catch((error: unknown) => error);
      expect(missing).toMatchObject({ code: 'ENOENT' });
      expect(isStorageObjectNotFound(missing)).toBe(true);
    } finally {
      await rm(path.join(REPOSITORY_ROOT_PATH, '.local', 'flydrive', bucket), {
        recursive: true,
        force: true,
      });
    }
  });

  it('reads workspace logs in order without including another version', async () => {
    const bucket = `flydrive-test-${randomUUID()}`;
    try {
      await uploadToS3(
        bucket,
        '123/1/2026-11-30T22-51-02.160291726Z.log',
        null,
        false,
        Buffer.from('second'),
      );
      await uploadToS3(
        bucket,
        '123/1/2026-11-30T22-51-01.160291726Z.log',
        null,
        false,
        Buffer.from('first'),
      );
      await uploadToS3(bucket, '123/11/2026-01.log', null, false, Buffer.from('other'));

      expect(await getStoredWorkspaceLogs(bucket, '123', 1)).toEqual(['first', 'second']);
      expect(await getStoredWorkspaceLogs(bucket, '123', 2)).toEqual([]);
    } finally {
      await rm(path.join(REPOSITORY_ROOT_PATH, '.local', 'flydrive', bucket), {
        recursive: true,
        force: true,
      });
    }
  });

  it('uses the S3 driver for production reads and workspace log listings', async () => {
    const requests: string[] = [];
    const uploads: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          uploads.push(Buffer.concat(chunks).toString());
          res.setHeader('etag', '"test"');
          res.end();
        });
      } else if (req.url?.includes('list-type=2')) {
        res.setHeader('content-type', 'application/xml');
        res.end(
          '<ListBucketResult><Name>logs</Name><Contents><Key>123/1/2026-11-30T22:51:01.160291726Z.log</Key><Size>5</Size><LastModified>2026-11-30T22:51:01.000Z</LastModified></Contents><IsTruncated>false</IsTruncated></ListBucketResult>',
        );
      } else if (req.url?.includes('forbidden')) {
        res.writeHead(403, { 'content-type': 'application/xml' });
        res.end('<Error><Code>AccessDenied</Code><Message>Access denied</Message></Error>');
      } else if (req.url?.includes('missing')) {
        res.writeHead(404, { 'content-type': 'application/xml' });
        res.end('<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>');
      } else {
        res.end('hello');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Server did not bind to TCP');
    try {
      await withConfig(
        {
          runningInEc2: true,
          awsServiceGlobalOptions: {
            endpoint: `http://127.0.0.1:${address.port}`,
            forcePathStyle: true,
            credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
          },
        },
        async () => {
          await uploadToS3('logs', 'buffer', null, false, Buffer.from('buffer contents'));
          await uploadBodyToS3('logs', 'stream', Readable.from([Buffer.from('stream contents')]));
          expect((await getFromS3('logs', '123/1/first.log', true)).toString()).toBe('hello');
          expect(await getStoredWorkspaceLogs('logs', '123', 1)).toEqual(['hello']);
          const missing = await getFromS3('logs', 'missing', false).catch(
            (error: unknown) => error,
          );
          expect(missing).toMatchObject({ cause: { name: 'NoSuchKey' } });
          expect(isStorageObjectNotFound(missing)).toBe(true);

          const forbidden = await getFromS3('logs', 'forbidden', false).catch(
            (error: unknown) => error,
          );
          expect(forbidden).toMatchObject({ cause: { name: 'AccessDenied' } });
          expect(isStorageObjectNotFound(forbidden)).toBe(false);
          expect(isStorageObjectNotFound(forbidden, { allowAmbiguousS3Errors: true })).toBe(true);
        },
      );
      expect(uploads).toEqual(['buffer contents', 'stream contents']);
      const listing = requests.find((request) => request.includes('list-type=2'));
      expect(new URL(listing!, 'http://localhost').searchParams.get('prefix')).toBe('123/1/');
      expect(requests.some((request) => decodeURIComponent(request).includes('T22:51:01'))).toBe(
        true,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('only treats ambiguous S3 errors as missing when requested', () => {
    const notFound = new S3ServiceException({
      name: 'NotFound',
      $fault: 'client',
      $metadata: { httpStatusCode: 404 },
    });
    const unavailable = new S3ServiceException({
      name: 'ServiceUnavailable',
      $fault: 'server',
      $metadata: { httpStatusCode: 503 },
    });
    expect(isStorageObjectNotFound(notFound)).toBe(false);
    expect(isStorageObjectNotFound(notFound, { allowAmbiguousS3Errors: true })).toBe(true);
    expect(isStorageObjectNotFound(unavailable, { allowAmbiguousS3Errors: true })).toBe(false);
    expect(isStorageObjectNotFound(new Error('unexpected'))).toBe(false);
  });
});
