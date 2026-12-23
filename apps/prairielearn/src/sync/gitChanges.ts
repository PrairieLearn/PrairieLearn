import path from 'node:path';

import { execa } from 'execa';
import { z } from 'zod';

/** Shared Git checks for sharing validation and partial sync. */
export async function readCourseFileChanges(
  coursePath: string,
  oldHash: string,
  newHash: string,
  {
    editedFiles = [],
    unchangedModeBasename,
  }: { editedFiles?: string[]; unchangedModeBasename?: string } = {},
) {
  const gitOptions = { cwd: coursePath, reject: false } as const;
  const diff = await execa(
    'git',
    [
      'diff',
      '--relative',
      '--no-renames',
      '--ignore-submodules=none',
      '--raw',
      '-z',
      oldHash,
      newHash,
      '--',
      '.',
    ],
    gitOptions,
  );
  if (diff.exitCode !== 0) return null;

  const changes = new Map<string, 'A' | 'D' | 'M'>();
  const changedModes = new Set<string>();
  const trackedPaths: string[] = [];
  const entries = diff.stdout.split('\0');
  const regularOrAbsent = /^(100644|100755|000000)$/;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const [modeBefore, modeAfter] = entries[index].slice(1).split(' ');
    if (!regularOrAbsent.test(modeBefore) || !regularOrAbsent.test(modeAfter)) return null;
    const file = entries[index + 1];
    if (
      path.posix.basename(file) === unchangedModeBasename &&
      (modeBefore !== modeAfter || modeBefore === '000000')
    ) {
      return null;
    }
    if (modeBefore !== modeAfter) changedModes.add(file);
    const status = modeBefore === '000000' ? 'A' : modeAfter === '000000' ? 'D' : 'M';
    changes.set(file, status);
  }
  if (changes.size === 0 && editedFiles.length === 0) {
    return { changes, changedModes, trackedPaths };
  }

  // Symlinks (120000) and gitlinks (160000) can reach files outside the verified diff.
  const tracked = await execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions);
  if (tracked.exitCode !== 0) return null;
  for (const entry of tracked.stdout.split('\0')) {
    if (!entry) continue;
    if (/^(120000|160000) /.test(entry)) return null;
    trackedPaths.push(entry.slice(entry.indexOf('\t') + 1));
  }
  return { changes, changedModes, trackedPaths };
}

export async function readJsonObjectAtRevision(coursePath: string, revision: string, file: string) {
  const blob = await execa('git', ['show', `${revision}:./${file}`], {
    cwd: coursePath,
    reject: false,
  });
  if (blob.exitCode !== 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(blob.stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(json);
  return parsed.success ? parsed.data : null;
}
