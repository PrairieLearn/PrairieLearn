import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { REPOSITORY_ROOT_PATH } from './paths.js';
import { writeLocalWorkspaceLog } from './storage-disk.js';

it('writes workspace logs where the main application reads them', async () => {
  const bucket = `flydrive-test-${randomUUID()}`;
  const bucketPath = path.join(REPOSITORY_ROOT_PATH, '.local', 'flydrive', bucket);
  try {
    await writeLocalWorkspaceLog({
      bucket,
      workspaceId: '123',
      version: '1',
      startedAt: '2026-11-30T22:51:01.160291726Z',
      logs: Buffer.from('workspace log'),
    });
    expect(
      await readFile(path.join(bucketPath, '123/1/2026-11-30T22-51-01.160291726Z.log'), 'utf8'),
    ).toBe('workspace log');
  } finally {
    await rm(bucketPath, { recursive: true, force: true });
  }
});
