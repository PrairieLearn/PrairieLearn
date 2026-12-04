import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createTwoFilesPatch } from 'diff';
import { execa } from 'execa';

import {
  MAX_REVIEW_BYTES,
  MAX_REVIEW_FILE_BYTES,
  type ReviewSnapshot,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';
import { getLockNameForCoursePath } from '../../../models/course.js';

/**
 * Deleted files' contents are shown only when all of them fit, so a large deletion (such as a
 * vendored library) doesn't send megabytes of removed lines to the browser.
 */
export const MAX_REVIEW_DISPLAYED_DELETION_BYTES = 5 * 1024 * 1024;

/** A file as it was before the review; `contents` is `null` when a deletion isn't shown. */
export interface ReviewBaseFile {
  size: number;
  contents: Buffer | null;
}

/** Original files by path; `null` for a file the review adds. */
type ReviewBaseFiles = Map<string, ReviewBaseFile | null>;

function tooLarge(path: string): never {
  throw new HttpStatusError(400, `Review file is too large: ${path}`);
}

/** Whether deleted files' contents are read and shown, given their total size. */
function showDeletions(snapshot: ReviewSnapshot, sizes: Map<string, number>) {
  let total = 0;
  for (const { path: file } of snapshot.deletions) total += sizes.get(file) ?? 0;
  return total <= MAX_REVIEW_DISPLAYED_DELETION_BYTES;
}

/** Proposed contents and the originals they replace must fit the review budget. */
function checkReviewBytes(snapshot: ReviewSnapshot, sizes: Map<string, number>) {
  let total = 0;
  for (const { path: file, contents } of snapshot.additions) {
    total += Buffer.byteLength(contents, 'base64') + (sizes.get(file) ?? 0);
  }
  if (total > MAX_REVIEW_BYTES) throw new HttpStatusError(400, 'Reviewed changes are too large.');
}

/** Local development reviews compare against, and then overwrite, the files on disk. */
async function readLocalFiles(coursePath: string, snapshot: ReviewSnapshot) {
  const sizes = new Map<string, number>();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const stat = await lstat(path.join(coursePath, file)).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && !stat.isFile()) {
      throw new HttpStatusError(400, `Course file cannot be reviewed: ${file}`);
    }
    if (stat) sizes.set(file, stat.size);
  }
  for (const { path: file } of snapshot.additions) {
    if ((sizes.get(file) ?? 0) > MAX_REVIEW_FILE_BYTES) tooLarge(file);
  }
  checkReviewBytes(snapshot, sizes);
  const show = showDeletions(snapshot, sizes);
  const files: ReviewBaseFiles = new Map();
  for (const { path: file } of snapshot.additions) {
    const size = sizes.get(file);
    files.set(
      file,
      size === undefined ? null : { size, contents: await readFile(path.join(coursePath, file)) },
    );
  }
  for (const { path: file } of snapshot.deletions) {
    const size = sizes.get(file);
    files.set(
      file,
      size === undefined
        ? null
        : { size, contents: show ? await readFile(path.join(coursePath, file)) : null },
    );
  }
  return files;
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

async function hasCommit(coursePath: string, commit: string) {
  const result = await execa('git', ['cat-file', '-e', `${commit}^{commit}`], {
    cwd: coursePath,
    reject: false,
  });
  return result.exitCode === 0;
}

export async function fetchMissingCommit(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  commit: string,
) {
  if (await hasCommit(course.path, commit)) return;
  await execa('git', ['fetch', '--', course.repository!, course.branch], {
    ...gitOptions(course),
    timeout: 30_000,
  });
  // A force-push can remove the reviewed commit from the branch.
  if (!(await hasCommit(course.path, commit))) {
    throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
  }
}

export interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  size: number;
}

/**
 * List every file in a commit. Reviews can name tens of thousands of paths, more than fit in a
 * command's arguments, and listing the whole tree takes about 0.1 s for 40,000 files.
 */
export async function listReviewTree(course: Pick<Course, 'path'>, commit: string) {
  const { stdout } = await execa(
    'git',
    ['--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', commit, '--', '.'],
    { ...gitOptions(course), encoding: 'buffer', stripFinalNewline: false },
  );
  const entries = new Map<string, TreeEntry>();
  for (const entry of Buffer.from(stdout).toString('utf8').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, type, sha, size] = entry.slice(0, tab).trim().split(/\s+/);
    entries.set(entry.slice(tab + 1), { mode, type, sha, size: Number(size) });
  }
  return entries;
}

/** Read blobs with one Git process instead of one per file. */
async function readBlobs(course: Pick<Course, 'path'>, shas: string[]) {
  if (shas.length === 0) return [];
  const { stdout } = await execa('git', ['cat-file', '--batch'], {
    ...gitOptions(course),
    input: shas.map((sha) => `${sha}\n`).join(''),
    encoding: 'buffer',
    stripFinalNewline: false,
    maxBuffer: Infinity,
  });
  const output = Buffer.from(stdout);
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const sha of shas) {
    const end = output.indexOf(0x0a, offset);
    const [name, type, size] = output.subarray(offset, end).toString('utf8').split(' ');
    if (name !== sha || type !== 'blob') throw new Error(`Could not read blob ${sha}`);
    const start = end + 1;
    blobs.push(output.subarray(start, start + Number(size)));
    // Each blob is followed by a newline.
    offset = start + Number(size) + 1;
  }
  return blobs;
}

/**
 * Check that the review can apply to the files in its base commit. Executable files keep their
 * mode when edited, so they are supported like other files.
 */
export function checkReviewBaseEntries(snapshot: ReviewSnapshot, entries: Map<string, TreeEntry>) {
  for (const file of snapshot.additions) {
    const entry = entries.get(file.path);
    if (!entry) continue;
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
      throw new HttpStatusError(400, `Only regular files can be reviewed: ${file.path}`);
    }
    if (entry.size > MAX_REVIEW_FILE_BYTES) tooLarge(file.path);
  }
  for (const file of snapshot.deletions) {
    const entry = entries.get(file.path);
    if (!entry) throw new HttpStatusError(400, `Deleted file does not exist: ${file.path}`);
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
      throw new HttpStatusError(400, `Only regular files can be reviewed: ${file.path}`);
    }
  }
}

/** Read immutable Git objects (or local files in development) without changing the checkout. */
export async function readReviewBaseFiles(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
): Promise<ReviewBaseFiles> {
  if (snapshot.type === 'local') return readLocalFiles(course.path, snapshot);
  await fetchMissingCommit(course, snapshot.baseCommit);
  const entries = await listReviewTree(course, snapshot.baseCommit);
  checkReviewBaseEntries(snapshot, entries);
  const sizes = new Map([...entries].map(([file, entry]) => [file, entry.size]));
  checkReviewBytes(snapshot, sizes);
  const read = [
    ...snapshot.additions,
    ...(showDeletions(snapshot, sizes) ? snapshot.deletions : []),
  ].filter((file) => entries.has(file.path));
  const blobs = await readBlobs(
    course,
    read.map((file) => entries.get(file.path)!.sha),
  );
  const contents = new Map(read.map((file, index) => [file.path, blobs[index]]));
  const files: ReviewBaseFiles = new Map();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const entry = entries.get(file);
    files.set(file, entry ? { size: entry.size, contents: contents.get(file) ?? null } : null);
  }
  return files;
}

export interface ReviewDiffFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** Size of the proposed contents, or of the original contents for a deletion. */
  bytes: number;
  /** A unified diff, or `null` for binary files and hidden deletions. */
  patch: string | null;
  /** A deletion whose contents aren't shown; see `MAX_REVIEW_DISPLAYED_DELETION_BYTES`. */
  hidden: boolean;
  /** Lines the patch adds and removes; both are 0 without a patch. */
  additions: number;
  deletions: number;
}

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

/**
 * @param base The original file, or `null` if the file is new.
 * @param contents The proposed base64 contents, or `undefined` if the file is deleted.
 */
export function createReviewDiffFile(
  filePath: string,
  base: ReviewBaseFile | null,
  contents: string | undefined,
): ReviewDiffFile {
  const change = contents === undefined ? 'deleted' : base === null ? 'added' : 'modified';
  if (base?.contents === null) {
    return {
      path: filePath,
      change,
      bytes: base.size,
      patch: null,
      hidden: true,
      additions: 0,
      deletions: 0,
    };
  }
  const old = base?.contents ?? Buffer.alloc(0);
  const next = contents === undefined ? Buffer.alloc(0) : Buffer.from(contents, 'base64');
  const binary = old.includes(0) || next.includes(0) || !isUtf8(old) || !isUtf8(next);
  const patch = binary
    ? null
    : createTwoFilesPatch(
        change === 'added' ? '/dev/null' : filePath,
        change === 'deleted' ? '/dev/null' : filePath,
        old.toString('utf8'),
        next.toString('utf8'),
      );
  return {
    path: filePath,
    change,
    bytes: change === 'deleted' ? old.length : next.length,
    patch,
    hidden: false,
    ...(patch === null ? { additions: 0, deletions: 0 } : countChangedLines(patch)),
  };
}

/** Build the displayed diff from the base files and proposed file contents. */
export async function createReviewDiff(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
) {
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
    const baseFiles = await readReviewBaseFiles(course, snapshot);
    const additions = new Map(snapshot.additions.map((file) => [file.path, file.contents]));
    return [...snapshot.additions, ...snapshot.deletions].map((file) =>
      createReviewDiffFile(file.path, baseFiles.get(file.path) ?? null, additions.get(file.path)),
    );
  });
}
