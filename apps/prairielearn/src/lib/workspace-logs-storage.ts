import { S3 } from '@aws-sdk/client-s3';
import { KeyNormalizer } from 'flydrive';

import { makeS3ClientConfig, makeStorageDisk } from './aws.js';
import { config } from './config.js';

export async function getStoredWorkspaceLogs(
  bucket: string,
  workspaceId: string,
  version: string | number,
): Promise<string[]> {
  const disk = makeStorageDisk(bucket);
  const prefix = `${new KeyNormalizer().normalize(`${workspaceId}/${version}`)}/`;
  if (config.runningInEc2) {
    // Flydrive's listing rejects legacy S3 keys containing colons in timestamps.
    const s3 = new S3(makeS3ClientConfig({ maxAttempts: 3 }));
    const { Contents } = await s3.listObjectsV2({ Bucket: bucket, Prefix: prefix, MaxKeys: 1000 });
    const logs: string[] = [];
    for (const item of Contents ?? []) {
      if (!item.Key) continue;
      const body = await disk.driver.get(item.Key);
      if (body) logs.push(body);
    }
    return logs;
  }

  // Disk.listAll strips the trailing slash, which would match other versions in S3.
  const { objects } = await disk.driver.listAll(prefix, { recursive: true });
  const logs: string[] = [];
  for (const item of Array.from(objects).slice(0, 1000)) {
    if (!item.isFile) continue;
    const body = await item.get();
    if (body) logs.push(body);
  }
  return logs;
}
