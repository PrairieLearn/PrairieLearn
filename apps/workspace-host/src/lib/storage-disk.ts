import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { Disk } from 'flydrive';
import { FSDriver } from 'flydrive/drivers/fs';

import { REPOSITORY_ROOT_PATH } from './paths.js';

const storageDisks = new Map<string, Disk>();

function makeLocalStorageDisk(bucket: string): Disk {
  let disk = storageDisks.get(bucket);
  if (!disk) {
    const storageDir = path.resolve(REPOSITORY_ROOT_PATH, '.local', 'flydrive', bucket);
    mkdirSync(storageDir, { recursive: true });
    disk = new Disk(new FSDriver({ location: storageDir, visibility: 'private' }));
    storageDisks.set(bucket, disk);
  }
  return disk;
}

export async function writeLocalWorkspaceLog({
  bucket,
  workspaceId,
  version,
  startedAt,
  logs,
}: {
  bucket: string;
  workspaceId: string;
  version: string;
  startedAt: string;
  logs: Buffer;
}): Promise<void> {
  const key = `${workspaceId}/${version}/${startedAt.replaceAll(':', '-')}.log`;
  await makeLocalStorageDisk(bucket).put(key, logs);
}
