import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

import { contains } from '@prairielearn/path-utils';

const JsonObjectSchema = z.record(z.string(), z.unknown());

/** Checks the authored change, including commits pending since the last sync. */
export async function readSingleJsonChange({
  coursePath,
  oldHash,
  newHash,
  infoPath,
}: {
  coursePath: string;
  oldHash: string;
  newHash: string;
  infoPath: string;
}) {
  if (!contains(coursePath, infoPath)) return null;
  const file = path.relative(coursePath, infoPath);
  const options = { cwd: coursePath, reject: false } as const;
  const diff = await execa(
    'git',
    ['diff', '--relative', '--no-renames', '--raw', '-z', oldHash, newHash, '--', '.'],
    options,
  );
  if (diff.exitCode !== 0) return null;
  const [header, changedFile, ...rest] = diff.stdout.split('\0');
  if (
    changedFile !== file ||
    rest.length !== 1 ||
    !/^:(100644|100755) \1 [0-9a-f]+ [0-9a-f]+ M$/.test(header)
  ) {
    return null;
  }

  const [previous, current, trackedFiles] = await Promise.all([
    execa('git', ['show', `${oldHash}:./${file}`], options),
    execa('git', ['show', `${newHash}:./${file}`], options),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], options),
  ]);
  // Another course file can point to this assessment's metadata.
  if (
    previous.exitCode !== 0 ||
    current.exitCode !== 0 ||
    trackedFiles.exitCode !== 0 ||
    trackedFiles.stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }

  try {
    const before = JsonObjectSchema.safeParse(JSON.parse(previous.stdout));
    const after = JsonObjectSchema.safeParse(JSON.parse(current.stdout));
    if (!before.success || !after.success) return null;
    return { before: before.data, after: after.data };
  } catch {
    return null;
  }
}
