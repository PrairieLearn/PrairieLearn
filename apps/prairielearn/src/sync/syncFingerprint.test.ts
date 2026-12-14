import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import fg from 'fast-glob';
import { expect, it } from 'vitest';

import { APP_ROOT_PATH } from '../lib/paths.js';

it('requires a SYNC_VERSION review when full sync rules change', async () => {
  // Read the same source files when Vitest runs against src/ or dist/.
  const src = join(APP_ROOT_PATH, 'src');
  const files = await fg(
    [
      'models/question-version.{ts,sql}',
      'schemas/**/*.ts',
      'sync/fromDisk/**/*.{ts,sql}',
      'sync/{course-db,dates,deduplicate,infofile,syncFromDisk}.ts',
      'sync/sharing.{ts,sql}',
      'sprocs/sync_*.sql',
    ],
    { cwd: src, ignore: ['**/*.test.ts'] },
  );

  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const contents = await readFile(join(src, file), 'utf8');
    hash.update(file).update('\0').update(contents.replaceAll('\r\n', '\n')).update('\0');
  }

  expect(
    hash.digest('hex'),
    'Review SYNC_VERSION in syncFingerprint.ts. If unchanged course files would produce different metadata or diagnostics, bump SYNC_VERSION. After reviewing, update the expected hash below.',
  ).toBe('f875234ce2929b844c99ab9cfdcc0ffc8c2c46147ae76992f1bf668baa3622eb');
});
