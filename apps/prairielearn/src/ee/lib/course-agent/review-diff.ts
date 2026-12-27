import { isUtf8 } from 'node:buffer';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';

import { createTwoFilesPatch } from 'diff';
import { execa } from 'execa';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import { config } from '../../../lib/config.js';
import { openCourseFile } from '../../../lib/course-files.js';
import type { Course } from '../../../lib/db-types.js';
import { getLockNameForCoursePath } from '../../../models/course.js';

const MAX_BASE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BASE_BYTES = 24 * 1024 * 1024;
const MAX_PATCH_BYTES = 500 * 1024;
const MAX_REVIEW_PATCH_BYTES = 1024 * 1024;
const MAX_DIFF_TIME_MS = 200;

type ReviewCourse = Pick<Course, 'path' | 'repository' | 'branch'>;

async function hasCommit(coursePath: string, commit: string) {
  const result = await execa('git', ['cat-file', '-e', `${commit}^{commit}`], {
    cwd: coursePath,
    reject: false,
  });
  return result.exitCode === 0;
}

/** Conflict checks need every blob ID, even for files too large to preview. */
export async function readReviewGitEntries(
  course: ReviewCourse,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
) {
  const options = {
    cwd: course.path,
    env: {
      ...process.env,
      ...(config.gitSshCommand ? { GIT_SSH_COMMAND: config.gitSshCommand } : {}),
    },
  };
  if (!(await hasCommit(course.path, snapshot.baseCommit))) {
    await execa('git', ['fetch', '--', course.repository!, course.branch], {
      ...options,
      timeout: 30_000,
    });
    // A force-push can remove the reviewed commit from the branch.
    if (!(await hasCommit(course.path, snapshot.baseCommit))) {
      throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
    }
  }
  const paths = [...snapshot.additions, ...snapshot.deletions].map((file) => file.path);
  const entries = new Map<string, { sha: string; size: number }>();
  if (paths.length > 0) {
    const { stdout } = await execa(
      'git',
      ['--literal-pathspecs', 'ls-tree', '-z', '-l', snapshot.baseCommit, '--', ...paths],
      options,
    );
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const [metadata, entryPath] = entry.split('\t');
      const [mode, type, sha, size] = metadata.trim().split(/\s+/);
      if (type !== 'blob' || mode !== '100644') {
        throw new HttpStatusError(
          400,
          `Only non-executable regular files are supported: ${entryPath}`,
        );
      }
      entries.set(entryPath, { sha, size: Number(size) });
    }
  }
  for (const file of snapshot.deletions) {
    if (!entries.has(file.path)) {
      throw new HttpStatusError(400, `Deleted file does not exist: ${file.path}`);
    }
  }
  return entries;
}

// null means a new file. An unread original must still show as modified or deleted.
type BaseFile = Buffer | { size: number } | null;

async function readLocalBase(coursePath: string, file: string, limit: number): Promise<BaseFile> {
  const stat = await lstat(path.join(coursePath, file)).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new HttpStatusError(400, `Course file cannot be reviewed: ${file}`);
  await using handle = await openCourseFile({ coursePath, workingPath: file });
  const { size } = await handle.stat();
  if (size > limit) return { size };
  // A local edit can grow the file while it is being read. The end offset is inclusive.
  const contents = await buffer(handle.createReadStream({ autoClose: false, end: size }));
  return contents.length === size ? contents : { size };
}

async function readGitBase(
  coursePath: string,
  entry: { sha: string; size: number } | undefined,
  limit: number,
): Promise<BaseFile> {
  if (!entry) return null;
  if (entry.size > limit) return { size: entry.size };
  const { stdout } = await execa('git', ['cat-file', 'blob', entry.sha], {
    cwd: coursePath,
    encoding: 'buffer',
    stripFinalNewline: false,
    maxBuffer: MAX_BASE_FILE_BYTES,
  });
  return Buffer.from(stdout);
}

export type ReviewDiffFile = {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** Proposed size, or original size for a deletion. */
  bytes: number;
  additions: number;
  deletions: number;
} & ({ patch: string; omitted?: never } | { patch: null; omitted: 'binary' | 'large' | 'limit' });

/** Count the lines a unified diff adds and removes. Its file headers end at the first hunk. */
function countChangedLines(patch: string) {
  let additions = 0;
  let deletions = 0;
  let inHunks = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) inHunks = true;
    else if (inHunks && line.startsWith('+')) additions += 1;
    else if (inHunks && line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

// jsdiff splits both inputs into lines before checking its timeout. Bound that
// allocation as well as the line comparisons, including newline-only files.
function tooManyLines(bytes: Buffer) {
  let start = 0;
  for (let i = 0; i < 100_000; i++) {
    const end = bytes.indexOf(10, start);
    if (end === -1) return false;
    start = end + 1;
  }
  return true;
}

export function createReviewDiffFile(
  filePath: string,
  base: BaseFile,
  contents: string | undefined,
  remaining = MAX_REVIEW_PATCH_BYTES,
  timeLeft = MAX_DIFF_TIME_MS,
): ReviewDiffFile {
  const change = contents === undefined ? 'deleted' : base === null ? 'added' : 'modified';
  const next = contents === undefined ? Buffer.alloc(0) : Buffer.from(contents, 'base64');
  const originalSize = Buffer.isBuffer(base) ? base.length : (base?.size ?? 0);
  const file = {
    path: filePath,
    change,
    bytes: change === 'deleted' ? originalSize : next.length,
    additions: 0,
    deletions: 0,
  } as const;
  if (base && !Buffer.isBuffer(base)) return { ...file, patch: null, omitted: 'large' };
  const old = base ?? Buffer.alloc(0);
  if (old.includes(0) || next.includes(0) || !isUtf8(old) || !isUtf8(next)) {
    return { ...file, patch: null, omitted: 'binary' };
  }
  // A patch must contain at least the difference in sizes. This also skips
  // oversized additions and deletions before decoding text or running jsdiff.
  const minimum = Math.abs(old.length - next.length);
  if (minimum > MAX_PATCH_BYTES || tooManyLines(old) || tooManyLines(next)) {
    return { ...file, patch: null, omitted: 'large' };
  }
  if (minimum > remaining || timeLeft <= 0) return { ...file, patch: null, omitted: 'limit' };
  const patch = createTwoFilesPatch(
    change === 'added' ? '/dev/null' : filePath,
    change === 'deleted' ? '/dev/null' : filePath,
    old.toString('utf8'),
    next.toString('utf8'),
    undefined,
    undefined,
    { timeout: Math.min(timeLeft, 25), maxEditLength: change === 'modified' ? 2000 : 20_000 },
  );
  if (patch === undefined || Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
    return { ...file, patch: null, omitted: 'large' };
  }
  if (Buffer.byteLength(patch) > remaining) return { ...file, patch: null, omitted: 'limit' };
  return { ...file, patch, ...countChangedLines(patch) };
}

/** Build the displayed diff from the base files and proposed file contents. */
export async function createReviewDiff(course: ReviewCourse, snapshot: ReviewSnapshot) {
  // Committed objects can be read while an editor job holds the course lock for its whole
  // save and sync. Only fetching a missing base or reading local files needs the lock.
  const locked = snapshot.type === 'local' || !(await hasCommit(course.path, snapshot.baseCommit));
  const run = <T>(fn: () => Promise<T>) =>
    locked
      ? namedLocks.doWithLock(
          getLockNameForCoursePath(course.path),
          {
            timeout: 5000,
            onNotAcquired: () => {
              throw new HttpStatusError(409, 'The course is being updated. Try again shortly.');
            },
          },
          fn,
        )
      : fn();
  return run(async () => {
    const entries =
      snapshot.type === 'github' ? await readReviewGitEntries(course, snapshot) : null;
    const paths = [...snapshot.additions, ...snapshot.deletions];
    const additions = new Map(snapshot.additions.map((file) => [file.path, file.contents]));
    let baseBudget = MAX_BASE_BYTES;
    const candidates = [];
    for (const { path } of paths) {
      const limit = Math.min(baseBudget, MAX_BASE_FILE_BYTES);
      const base = entries
        ? await readGitBase(course.path, entries.get(path), limit)
        : await readLocalBase(course.path, path, limit);
      if (Buffer.isBuffer(base)) baseBudget -= base.length;
      const contents = additions.get(path);
      const nextSize = contents === undefined ? 0 : Buffer.byteLength(contents, 'base64');
      const oldSize = Buffer.isBuffer(base) ? base.length : (base?.size ?? 0);
      candidates.push({ path, base, contents, minimum: Math.abs(oldSize - nextSize) });
    }
    // Try small changes first, including edits in large files. Preserve the original
    // order in the viewer and charge only patches that will actually be displayed.
    let remaining = MAX_REVIEW_PATCH_BYTES;
    const deadline = performance.now() + MAX_DIFF_TIME_MS;
    const files = new Map<string, ReviewDiffFile>();
    for (const { path, base, contents } of candidates.sort((a, b) => a.minimum - b.minimum)) {
      const file = createReviewDiffFile(
        path,
        base,
        contents,
        remaining,
        deadline - performance.now(),
      );
      if (file.patch !== null) remaining -= Buffer.byteLength(file.patch);
      files.set(path, file);
    }
    return paths.map(({ path }) => files.get(path)!);
  });
}
