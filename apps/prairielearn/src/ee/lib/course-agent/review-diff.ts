import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createTwoFilesPatch } from 'diff';
import { execa } from 'execa';

import { MAX_REVIEW_BYTES, type ReviewSnapshot } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';
import { getLockNameForCoursePath } from '../../../models/course.js';

// Limits on the lines a review shows, so a large change can't tie up the server or the browser.
// Files past them are still listed, and saved if approved.
export const MAX_FILE_PREVIEW_BYTES = 500 * 1024;
export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
// Comparing blocks other requests, and an edit that rewrites thousands of lines can take 20 seconds.
const MAX_COMPARE_MS = 1000;

/** Original sizes by path, and a way to read originals, from disk or from Git. */
interface ReviewBase {
  sizes: Map<string, number>;
  read: (paths: string[]) => Promise<Map<string, Buffer>>;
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
      const files = new Map<string, Buffer>();
      for (const file of paths) files.set(file, await readFile(path.join(coursePath, file)));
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
  const output = Buffer.from(stdout.buffer, stdout.byteOffset, stdout.length);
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
async function readReviewBase(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
): Promise<ReviewBase> {
  if (snapshot.type === 'local') return await readLocalBase(course.path, snapshot);
  const entries = await readReviewBaseTree(course, snapshot);
  return {
    sizes: new Map([...entries].map(([file, entry]) => [file, entry.size])),
    read: async (paths) => {
      const blobs = await readBlobs(
        course,
        paths.map((file) => entries.get(file)!.sha),
      );
      return new Map(paths.map((file, index) => [file, blobs[index]]));
    },
  };
}

export interface ReviewDiffFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** Size of the proposed contents, or of the original contents for a deletion. */
  bytes: number;
  /** A unified diff, or `null` for binary and hidden files. */
  patch: string | null;
  /** Whether the file is past the preview limits, so its lines are left out. */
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

function isBinary(contents: Buffer) {
  return contents.includes(0) || !isUtf8(contents);
}

/** The first files whose sizes add up to at most `limit`. */
function takeWithin<File>(files: File[], limit: number, size: (file: File) => number) {
  let total = 0;
  return files.filter((file) => (total += size(file)) <= limit);
}

/** Build the displayed diff from the base files and proposed file contents. */
export async function createReviewDiff(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
  contents: Map<string, Buffer>,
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
    const { sizes, read } = await readReviewBase(course, snapshot);
    const files = [...snapshot.additions, ...snapshot.deletions].map(({ path: file }) => {
      const proposed = contents.get(file);
      const originalBytes = sizes.get(file);
      const change: ReviewDiffFile['change'] =
        proposed === undefined ? 'deleted' : originalBytes === undefined ? 'added' : 'modified';
      return {
        path: file,
        change,
        bytes: proposed?.length ?? originalBytes ?? 0,
        originalBytes: originalBytes ?? 0,
        proposed: proposed ?? Buffer.alloc(0),
      };
    });

    // A unified diff by path, or `null` for a binary file. Files past the limits have no entry.
    const patches = new Map<string, string | null>();
    for (const file of files) {
      if (isBinary(file.proposed)) patches.set(file.path, null);
    }
    const text = files.filter((file) => !patches.has(file.path));
    // Edits most need checking, so they go first, starting with the smallest so that a large file
    // can't use up the limits.
    const edits = text
      .filter((file) => file.change === 'modified')
      .sort((a, b) => a.originalBytes - b.originalBytes);
    // An added or deleted file shows every line, so its size tells whether it fits.
    const others = text.filter(
      (file) => file.change !== 'modified' && file.bytes <= MAX_FILE_PREVIEW_BYTES,
    );
    const shown = [
      // All of these originals are in memory together, like the review's own files.
      ...takeWithin(edits, MAX_REVIEW_BYTES, (file) => file.originalBytes),
      ...takeWithin(others, MAX_PREVIEW_BYTES, (file) => file.bytes),
    ];
    const originals = await read(shown.map((file) => file.path).filter((file) => sizes.has(file)));
    let bytesLeft = MAX_PREVIEW_BYTES;
    let msLeft = MAX_COMPARE_MS;
    for (const { path: file, change, proposed } of shown) {
      const original = originals.get(file) ?? Buffer.alloc(0);
      if (isBinary(original)) {
        patches.set(file, null);
        continue;
      }
      // Only edits have lines to match. Leave time for the edits after this one.
      const timeout = change === 'modified' ? msLeft / 2 : Infinity;
      if (timeout <= 0) continue;
      const start = performance.now();
      const patch = createTwoFilesPatch(
        change === 'added' ? '/dev/null' : file,
        change === 'deleted' ? '/dev/null' : file,
        original.toString('utf8'),
        proposed.toString('utf8'),
        undefined,
        undefined,
        { timeout },
      );
      msLeft -= performance.now() - start;
      if (patch !== undefined && patch.length <= Math.min(MAX_FILE_PREVIEW_BYTES, bytesLeft)) {
        patches.set(file, patch);
        bytesLeft -= patch.length;
      }
    }

    return files.map(({ path: file, change, bytes }): ReviewDiffFile => {
      const patch = patches.get(file);
      return {
        path: file,
        change,
        bytes,
        patch: patch ?? null,
        hidden: patch === undefined,
        ...countChangedLines(patch ?? ''),
      };
    });
  });
}
