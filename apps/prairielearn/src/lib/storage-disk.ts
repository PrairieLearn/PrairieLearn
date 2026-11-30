import path from 'node:path';

import { Disk } from 'flydrive';
import { FSDriver } from 'flydrive/drivers/fs';
import fs from 'fs-extra';

const storageDisks = new Map<string, Disk>();

export function makeLocalStorageDisk(bucket: string): Disk {
  let disk = storageDisks.get(bucket);
  if (!disk) {
    const storageDir = path.resolve('.local', 'flydrive', bucket);
    fs.ensureDirSync(storageDir);
    disk = new Disk(
      new FSDriver({
        location: storageDir,
        visibility: 'private',
        urlBuilder: {
          async generateURL() {
            throw new Error('URL generation is not supported for local filesystem storage');
          },
        },
      }),
    );
    storageDisks.set(bucket, disk);
  }
  return disk;
}
