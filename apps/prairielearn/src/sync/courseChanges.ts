import { once } from 'es-toolkit';
import { execa } from 'execa';
import { z } from 'zod';

export type CourseChanges = NonNullable<Awaited<ReturnType<typeof readCourseChanges>>>;

/** Read a revision pair once per planning phase, checking the index only for a candidate. */
export async function readCourseChanges(coursePath: string, oldHash: string, newHash: string) {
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
  const entries = diff.stdout.split('\0');
  const regularOrAbsent = /^(100644|100755|000000)$/;
  for (let index = 0; index < entries.length - 1; index += 2) {
    const [modeBefore, modeAfter] = entries[index].slice(1).split(' ');
    if (!regularOrAbsent.test(modeBefore) || !regularOrAbsent.test(modeAfter)) return null;
    const file = entries[index + 1];
    if (modeBefore !== modeAfter) changedModes.add(file);
    const status = modeBefore === '000000' ? 'A' : modeAfter === '000000' ? 'D' : 'M';
    changes.set(file, status);
  }
  const getTrackedPaths = once(async () => {
    // Symlinks (120000) and gitlinks (160000) can reach files outside the verified diff.
    const tracked = await execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions);
    if (tracked.exitCode !== 0) return null;
    const entries = tracked.stdout.split('\0').filter(Boolean);
    if (entries.some((entry) => /^(120000|160000) /.test(entry))) return null;
    return entries.map((entry) => entry.slice(entry.indexOf('\t') + 1));
  });
  return { changes, changedModes, getTrackedPaths };
}

export function parseJsonObject(contents: string) {
  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function readJsonAtRevision(coursePath: string, revision: string, file: string) {
  const blob = await execa('git', ['show', `${revision}:./${file}`], {
    cwd: coursePath,
    reject: false,
  });
  return blob.exitCode === 0 ? parseJsonObject(blob.stdout) : null;
}
