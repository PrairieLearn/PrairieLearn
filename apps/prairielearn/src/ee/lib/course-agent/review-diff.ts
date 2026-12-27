import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { createTwoFilesPatch, formatPatch, structuredPatch } from 'diff';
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
 * Deleted files' contents are shown only when all of them fit these budgets, so a large deletion
 * (such as a vendored library or thousands of small files) doesn't send megabytes of patches or
 * thousands of parsed diffs to the browser.
 */
export const MAX_REVIEW_DISPLAYED_DELETION_BYTES = 5 * 1024 * 1024;
export const MAX_REVIEW_DISPLAYED_DELETION_FILES = 200;

/** A file as it was before the review; `contents` is `null` when a deletion isn't shown. */
export interface ReviewBaseFile {
  size: number;
  contents: Buffer | null;
}

/** Original sizes by path, and a way to read originals, from disk or from Git. */
interface ReviewBase {
  sizes: Map<string, number>;
  read: (paths: string[]) => Promise<Buffer[]>;
}

/** Local development reviews compare against, and then overwrite, the files on disk. */
async function readLocalBase(coursePath: string, snapshot: ReviewSnapshot): Promise<ReviewBase> {
  const sizes = new Map<string, number>();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const stat = await lstat(path.join(coursePath, file)).catch((error: NodeJS.ErrnoException) => {
      // ENOTDIR: the review replaces a file on this path with a directory.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    // A directory that a proposed file replaces; its files are among the deletions.
    if (!stat || stat.isDirectory()) continue;
    if (!stat.isFile()) throw new HttpStatusError(400, `Course file cannot be reviewed: ${file}`);
    sizes.set(file, stat.size);
  }
  return {
    sizes,
    read: async (paths) => {
      const files: Buffer[] = [];
      for (const file of paths) files.push(await readFile(path.join(coursePath, file)));
      return files;
    },
  };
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

export interface TreeEntry {
  mode: string;
  sha: string;
  size: number;
}

/** Symlinks and submodules can't be reviewed; executable files keep their mode when edited. */
export function isRegularFile(entry: TreeEntry) {
  return entry.mode === '100644' || entry.mode === '100755';
}

/**
 * List every file in a commit. Reviews can name tens of thousands of paths, more than fit in a
 * command's arguments, and listing the whole tree takes about 0.1 s for 40,000 files.
 */
export async function listReviewTree(course: Pick<Course, 'path'>, commit: string) {
  const { stdout } = await execa('git', ['ls-tree', '-r', '-z', '-l', commit], {
    ...gitOptions(course),
    encoding: 'buffer',
    stripFinalNewline: false,
  });
  const entries = new Map<string, TreeEntry>();
  for (const entry of Buffer.from(stdout).toString('utf8').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, , sha, size] = entry.slice(0, tab).trim().split(/\s+/);
    entries.set(entry.slice(tab + 1), { mode, sha, size: size === '-' ? 0 : Number(size) });
  }
  return entries;
}

/** Fetch the review's base commit if needed, and check that the review applies to its files. */
export async function readReviewBaseTree(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
) {
  if (!(await hasCommit(course.path, snapshot.baseCommit))) {
    await execa('git', ['fetch', '--', course.repository!, course.branch], {
      ...gitOptions(course),
      timeout: 30_000,
    });
    // A force-push can remove the reviewed commit from the branch.
    if (!(await hasCommit(course.path, snapshot.baseCommit))) {
      throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
    }
  }
  const entries = await listReviewTree(course, snapshot.baseCommit);
  for (const { path: file } of snapshot.deletions) {
    if (!entries.has(file)) throw new HttpStatusError(400, `Deleted file does not exist: ${file}`);
  }
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const entry = entries.get(file);
    if (entry && !isRegularFile(entry)) {
      throw new HttpStatusError(400, `Only regular files can be reviewed: ${file}`);
    }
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

/** Read immutable Git objects (or local files in development) without changing the checkout. */
async function readReviewBaseFiles(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
) {
  let base: ReviewBase;
  if (snapshot.type === 'local') {
    base = await readLocalBase(course.path, snapshot);
  } else {
    const entries = await readReviewBaseTree(course, snapshot);
    base = {
      sizes: new Map([...entries].map(([file, entry]) => [file, entry.size])),
      read: (paths) =>
        readBlobs(
          course,
          paths.map((file) => entries.get(file)!.sha),
        ),
    };
  }
  const { sizes } = base;
  // Proposed contents and the originals they replace must fit the review budget.
  let total = 0;
  for (const { path: file, contents } of snapshot.additions) {
    if ((sizes.get(file) ?? 0) > MAX_REVIEW_FILE_BYTES) {
      throw new HttpStatusError(400, `Review file is too large: ${file}`);
    }
    total += Buffer.byteLength(contents, 'base64') + (sizes.get(file) ?? 0);
  }
  if (total > MAX_REVIEW_BYTES) throw new HttpStatusError(400, 'Reviewed changes are too large.');
  const deleted = snapshot.deletions.reduce((sum, file) => sum + (sizes.get(file.path) ?? 0), 0);
  const showDeletions =
    snapshot.deletions.length <= MAX_REVIEW_DISPLAYED_DELETION_FILES &&
    deleted <= MAX_REVIEW_DISPLAYED_DELETION_BYTES;
  const shown = [...snapshot.additions, ...(showDeletions ? snapshot.deletions : [])]
    .map((file) => file.path)
    .filter((file) => sizes.has(file));
  const contents = await base.read(shown);
  const read = new Map(shown.map((file, index) => [file, contents[index]]));
  const files = new Map<string, ReviewBaseFile | null>();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const size = sizes.get(file);
    files.set(file, size === undefined ? null : { size, contents: read.get(file) ?? null });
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

// Line comparisons run synchronously and can take many seconds for a rewritten file.
const MAX_COMPARE_MS = 1000;

function createPatch(
  oldName: string,
  newName: string,
  old: string,
  next: string,
  deadline: number,
) {
  // Adding or removing every line needs no comparison.
  if (old === '' || next === '' || old === next) {
    return createTwoFilesPatch(oldName, newName, old, next);
  }
  const timeout = deadline - Date.now();
  // A rewrite can use up the whole budget. Still show small edits to later files without
  // giving each of them a fresh timeout.
  const options = timeout > 0 ? { timeout } : { maxEditLength: 16 };
  const compared = createTwoFilesPatch(oldName, newName, old, next, undefined, undefined, options);
  if (compared !== undefined) return compared;

  // Show all lines as replaced. Let the patch library handle missing final newlines on each side.
  const patch = structuredPatch(oldName, newName, old, '');
  const removed = patch.hunks[0];
  const added = structuredPatch(oldName, newName, '', next).hunks[0];
  const hunk = {
    ...added,
    oldStart: 1,
    oldLines: removed.oldLines,
    lines: [...removed.lines, ...added.lines],
  };
  return formatPatch({ ...patch, hunks: [hunk] });
}

/**
 * @param base The original file, or `null` if the file is new.
 * @param contents The proposed base64 contents, or `undefined` if the file is deleted.
 * @param deadline When to limit comparisons to small edits.
 */
export function createReviewDiffFile(
  filePath: string,
  base: ReviewBaseFile | null,
  contents: string | undefined,
  deadline = Infinity,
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
    : createPatch(
        change === 'added' ? '/dev/null' : filePath,
        change === 'deleted' ? '/dev/null' : filePath,
        old.toString('utf8'),
        next.toString('utf8'),
        deadline,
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
    const deadline = Date.now() + MAX_COMPARE_MS;
    const files: ReviewDiffFile[] = [];
    for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
      files.push(
        createReviewDiffFile(file, baseFiles.get(file) ?? null, additions.get(file), deadline),
      );
      // Yield between batches so a large review doesn't monopolize the server.
      if (files.length % 64 === 0) await setImmediate();
    }
    return files;
  });
}
