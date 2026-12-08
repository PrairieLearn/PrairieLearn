import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';

import {
  MAX_REVIEW_FILES,
  MAX_REVIEW_PATH_BYTES,
  ReviewPathSchema,
  type ReviewSnapshot,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';

export interface DiffTreeEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: 'A' | 'M' | 'D' | 'T';
  path: string;
}

/** Symlinks and submodules can't be reviewed; executable files keep their mode when edited. */
export function isRegularFileMode(mode: string) {
  return mode === '100644' || mode === '100755';
}

function gitOptions(course: Pick<Course, 'path'>) {
  return {
    cwd: course.path,
    env: {
      ...process.env,
      ...(config.gitSshCommand ? { GIT_SSH_COMMAND: config.gitSshCommand } : {}),
    },
  };
}

export async function hasCommit(coursePath: string, commit: string) {
  const result = await execa('git', ['cat-file', '-e', `${commit}^{commit}`], {
    cwd: coursePath,
    reject: false,
  });
  return result.exitCode === 0;
}

/** Fetch the review's base commit if missing from the local course checkout. */
export async function ensureReviewBaseCommit(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  baseCommit: string,
) {
  if (await hasCommit(course.path, baseCommit)) return;
  await execa('git', ['fetch', '--', course.repository!, course.branch], {
    ...gitOptions(course),
    timeout: 30_000,
  });
  // A force-push can remove the reviewed commit from the branch.
  if (!(await hasCommit(course.path, baseCommit))) {
    throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
  }
}

/** Parse `git diff-tree -r --no-renames -z` output. */
export function parseDiffTree(output: Uint8Array): DiffTreeEntry[] {
  const parts = Buffer.from(output).toString('utf8').split('\0');
  const entries: DiffTreeEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const filePath = parts[i + 1];
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(' ');
    if (status !== 'A' && status !== 'M' && status !== 'D' && status !== 'T') {
      throw new HttpStatusError(400, `Unsupported change type (${status}) for ${filePath}`);
    }
    entries.push({ oldMode, newMode, oldSha, newSha, status, path: filePath });
  }
  return entries;
}

/**
 * Unbundle a review into an isolated temporary bare repo (using `course.path/.git/objects` as a
 * read-only alternate for GitHub reviews so `course.path/.git` is never mutated), validate its
 * commit structure and entries, and run `fn`.
 */
export async function withReviewBundle<T>(
  course: Pick<Course, 'path'>,
  snapshot: ReviewSnapshot,
  bundlePath: string,
  fn: (bundle: { gitDir: string; entries: DiffTreeEntry[] }) => Promise<T>,
): Promise<T> {
  const gitDir = await mkdtemp(path.join(os.tmpdir(), 'pl-review-bundle-'));
  try {
    await execa('git', ['init', '--bare', gitDir]);
    if (snapshot.type === 'github') {
      await writeFile(
        path.join(gitDir, 'objects/info/alternates'),
        `${path.join(course.path, '.git/objects')}\n`,
      );
    }
    await execa('git', ['-C', gitDir, 'bundle', 'unbundle', bundlePath]);
    const { stdout: parentsLine } = await execa('git', [
      '-C',
      gitDir,
      'rev-list',
      '--parents',
      '-n',
      '1',
      snapshot.commit,
    ]);
    const [commit, ...parents] = parentsLine.trim().split(' ');
    if (commit !== snapshot.commit || parents.length !== 1 || parents[0] !== snapshot.baseCommit) {
      throw new HttpStatusError(400, 'Review bundle commits do not match the review metadata.');
    }
    const { stdout } = await execa(
      'git',
      ['-C', gitDir, 'diff-tree', '-r', '--no-renames', '-z', snapshot.baseCommit, snapshot.commit],
      { encoding: 'buffer', stripFinalNewline: false, maxBuffer: Infinity },
    );
    const entries = parseDiffTree(stdout);
    if (entries.length > MAX_REVIEW_FILES) {
      throw new HttpStatusError(400, `A review may change at most ${MAX_REVIEW_FILES} files.`);
    }
    let pathBytes = 0;
    for (const entry of entries) {
      if (!ReviewPathSchema.safeParse(entry.path).success) {
        throw new HttpStatusError(400, `Invalid review path: ${entry.path}`);
      }
      if (entry.status !== 'A' && !isRegularFileMode(entry.oldMode)) {
        throw new HttpStatusError(400, `Only regular files can be reviewed: ${entry.path}`);
      }
      if (entry.status !== 'D' && !isRegularFileMode(entry.newMode)) {
        throw new HttpStatusError(400, `Only regular files can be reviewed: ${entry.path}`);
      }
      pathBytes += Buffer.byteLength(entry.path, 'utf8');
      if (pathBytes > MAX_REVIEW_PATH_BYTES) {
        throw new HttpStatusError(400, 'The changed file paths exceed the review size limit.');
      }
    }
    return await fn({ gitDir, entries });
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}
