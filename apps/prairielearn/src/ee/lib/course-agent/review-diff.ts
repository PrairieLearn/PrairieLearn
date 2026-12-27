import { isUtf8 } from 'node:buffer';
import { lstat } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';

import { createTwoFilesPatch } from 'diff';
import { execa } from 'execa';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import { config } from '../../../lib/config.js';
import { openCourseFile, resolveCourseEntry } from '../../../lib/course-files.js';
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
  snapshot: { baseCommit: string; additions: { path: string }[]; deletions: { path: string }[] },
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

async function readLocalEntry(coursePath: string, file: string) {
  const entry = await resolveCourseEntry(coursePath, file);
  const stat = await lstat(entry).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new HttpStatusError(400, `Course file cannot be reviewed: ${file}`);
  return { size: stat.size };
}

// null means a new file. Keep the size of an unread original for modifications and deletions.
type BaseFile = Buffer | { size: number; omitted: 'large' | 'limit' } | null;

async function readBase(
  coursePath: string,
  file: string,
  entry: { size: number; sha?: string } | undefined,
  nextSize: number,
  remaining: number,
): Promise<BaseFile> {
  if (!entry) return null;
  const { size, sha } = entry;
  // Even a patch with no context must include the difference in file sizes.
  if (size > MAX_BASE_FILE_BYTES || Math.abs(size - nextSize) > MAX_PATCH_BYTES) {
    return { size, omitted: 'large' };
  }
  if (size > remaining) return { size, omitted: 'limit' };
  if (sha) {
    const { stdout } = await execa('git', ['cat-file', 'blob', sha], {
      cwd: coursePath,
      encoding: 'buffer',
      stripFinalNewline: false,
      maxBuffer: MAX_BASE_FILE_BYTES,
    });
    return Buffer.from(stdout);
  }
  await using handle = await openCourseFile({ coursePath, workingPath: file });
  // A local edit can grow the file while it is being read. The end offset is inclusive.
  const contents = await buffer(handle.createReadStream({ autoClose: false, end: size }));
  return contents.length === size ? contents : { size, omitted: 'large' };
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
function exceedsLineLimits(bytes: Buffer) {
  let start = 0;
  for (let i = 0; i < 100_000; i++) {
    const end = bytes.indexOf(10, start);
    if (end === -1) return bytes.length - start > MAX_PATCH_BYTES;
    if (end - start > MAX_PATCH_BYTES) return true;
    start = end + 1;
  }
  return true;
}

export function createReviewDiffFile(
  filePath: string,
  base: BaseFile,
  contents: string | undefined,
  timeLeft = MAX_DIFF_TIME_MS,
): ReviewDiffFile {
  const change = contents === undefined ? 'deleted' : base === null ? 'added' : 'modified';
  const originalSize = Buffer.isBuffer(base) ? base.length : (base?.size ?? 0);
  const file = {
    path: filePath,
    change,
    bytes: contents === undefined ? originalSize : Buffer.byteLength(contents, 'base64'),
    additions: 0,
    deletions: 0,
  } as const;
  if (base && !Buffer.isBuffer(base)) return { ...file, patch: null, omitted: base.omitted };
  if (timeLeft <= 0) return { ...file, patch: null, omitted: 'limit' };
  const next = contents === undefined ? Buffer.alloc(0) : Buffer.from(contents, 'base64');
  const old = base ?? Buffer.alloc(0);
  if (old.includes(0) || next.includes(0) || !isUtf8(old) || !isUtf8(next)) {
    return { ...file, patch: null, omitted: 'binary' };
  }
  // A patch must contain at least the difference in sizes. This also skips
  // oversized additions and deletions before decoding text or running jsdiff.
  const minimum = Math.abs(old.length - next.length);
  if (minimum > MAX_PATCH_BYTES || exceedsLineLimits(old) || exceedsLineLimits(next)) {
    return { ...file, patch: null, omitted: 'large' };
  }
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
    const paths: { path: string; contents?: string }[] = [
      ...snapshot.additions,
      ...snapshot.deletions,
    ];
    const candidates = [];
    for (const [index, { path, contents }] of paths.entries()) {
      const entry = entries ? entries.get(path) : await readLocalEntry(course.path, path);
      const nextSize = contents === undefined ? 0 : Buffer.byteLength(contents, 'base64');
      candidates.push({
        index,
        path,
        contents,
        entry,
        nextSize,
        size: Math.max(entry?.size ?? 0, nextSize),
      });
    }

    // Spend the read and computation budgets on smaller inputs first. Git and
    // filesystem latency don't count against the time allowed for generating diffs.
    let baseBudget = MAX_BASE_BYTES;
    let timeLeft = MAX_DIFF_TIME_MS;
    let patchBytes = 0;
    const displayed: { index: number; bytes: number }[] = [];
    const files: ReviewDiffFile[] = [];
    for (const { index, path, contents, entry, nextSize } of candidates.sort(
      (a, b) => a.size - b.size,
    )) {
      const base = await readBase(
        course.path,
        path,
        entry,
        nextSize,
        timeLeft > 0 ? baseBudget : 0,
      );
      if (Buffer.isBuffer(base)) baseBudget -= base.length;
      const start = performance.now();
      const file = createReviewDiffFile(path, base, contents, timeLeft);
      timeLeft -= performance.now() - start;
      files[index] = file;
      if (file.patch === null) continue;

      // A large input can yield a tiny patch. Drop the largest preview if the
      // new one puts us over budget, without reordering files in the viewer.
      const bytes = Buffer.byteLength(file.patch);
      displayed.push({ index, bytes });
      patchBytes += bytes;
      if (patchBytes > MAX_REVIEW_PATCH_BYTES) {
        displayed.sort((a, b) => a.bytes - b.bytes);
        const largest = displayed.pop()!;
        patchBytes -= largest.bytes;
        files[largest.index] = {
          ...files[largest.index],
          additions: 0,
          deletions: 0,
          patch: null,
          omitted: 'limit',
        };
      }
    }
    return files;
  });
}
