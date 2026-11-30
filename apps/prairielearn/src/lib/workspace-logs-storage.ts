import { KeyNormalizer } from 'flydrive';

import { makeStorageDisk } from './aws.js';

export async function getStoredWorkspaceLogs(
  bucket: string,
  workspaceId: string,
  version: string | number,
): Promise<string[]> {
  const disk = makeStorageDisk(bucket);
  const prefix = `${new KeyNormalizer().normalize(`${workspaceId}/${version}`)}/`;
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
