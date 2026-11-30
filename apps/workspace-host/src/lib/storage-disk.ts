import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { Disk } from 'flydrive';
import { FSDriver } from 'flydrive/drivers/fs';

const storageDisks = new Map<string, Disk>();

export function makeLocalStorageDisk(bucket: string): Disk {
  let disk = storageDisks.get(bucket);
  if (!disk) {
    const storageDir = path.resolve('.local', 'flydrive', bucket);
    mkdirSync(storageDir, { recursive: true });
    disk = new Disk(new FSDriver({ location: storageDir, visibility: 'private' }));
    storageDisks.set(bucket, disk);
  }
  return disk;
}
