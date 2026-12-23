import path from 'node:path';

import { execa } from 'execa';

/**
 * Partial sync runs Git commands and queries for each question whose metadata changed, and compares
 * every changed file with every question. A full sync is faster for a larger edit than this.
 */
const MAX_CHANGED_INFO_FILES = 100;
const MAX_CHANGED_FILES = 5000;

/** Shared Git checks for sharing validation and partial sync. Null means neither can be partial. */
export async function readQuestionContentChanges(
  coursePath: string,
  oldHash: string,
  newHash: string,
  {
    editedFiles = [],
    requireUnchangedMetadataMode = false,
  }: { editedFiles?: string[]; requireUnchangedMetadataMode?: boolean } = {},
): Promise<Map<string, 'A' | 'D' | 'M'> | null> {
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
  let changedInfoFiles = 0;
  const entries = diff.stdout.split('\0');
  const regularOrAbsent = /^(100644|100755|000000)$/;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const [modeBefore, modeAfter] = entries[index].slice(1).split(' ');
    if (!regularOrAbsent.test(modeBefore) || !regularOrAbsent.test(modeAfter)) return null;
    const file = entries[index + 1];
    if (path.posix.basename(file) === 'info.json') {
      changedInfoFiles++;
      if (changedInfoFiles > MAX_CHANGED_INFO_FILES) return null;
      if (requireUnchangedMetadataMode && (modeBefore !== modeAfter || modeBefore === '000000')) {
        return null;
      }
    }
    const status = modeBefore === '000000' ? 'A' : modeAfter === '000000' ? 'D' : 'M';
    changes.set(file, status);
  }
  if (changes.size > MAX_CHANGED_FILES) return null;
  if (changes.size === 0 && editedFiles.length === 0) return changes;

  // Symlinks (120000) and gitlinks (160000) can reach files outside the verified diff.
  const tracked = await execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions);
  if (
    tracked.exitCode !== 0 ||
    tracked.stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }
  return changes;
}
