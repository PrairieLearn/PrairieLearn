import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';

import { createTwoFilesPatch } from 'diff';
import { execa } from 'execa';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import { config } from '../../../lib/config.js';
import type { Course } from '../../../lib/db-types.js';
import { getLockNameForCoursePath } from '../../../models/course.js';

import type { DownloadedReview } from './client.js';

// Limits on the lines a review shows, so a large change can't tie up the server or the browser.
// Files past them are still listed, and saved if approved.
export const MAX_FILE_PREVIEW_BYTES = 500 * 1024;
export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
// An edited file can be larger, since few of its lines may have changed.
export const MAX_EDITED_FILE_BYTES = 5 * 1024 * 1024;
// Comparing blocks other requests, and finding many lines that only moved takes seconds.
const MAX_CHANGED_LINES = 10_000;
// Nobody reads the contents of a large deletion, such as a copy of a library.
export const MAX_SHOWN_DELETIONS = 200;

/** Original sizes by path, and a way to read each original, from disk or from Git. */
interface ReviewBase extends Disposable {
  sizes: Map<string, number>;
  read: (path: string) => Promise<Buffer>;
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
    if (stat.isSymbolicLink() && snapshot.deletions.some((entry) => entry.path === file)) continue;
    if (!stat.isFile()) throw new HttpStatusError(400, `Course file cannot be reviewed: ${file}`);
    sizes.set(file, stat.size);
  }
  return {
    sizes,
    read: (file) => readFile(path.join(coursePath, file)),
    [Symbol.dispose]: () => {},
  };
}

async function hasCommit(coursePath: string, commit: string) {
  const result = await execa('git', ['cat-file', '-e', `${commit}^{commit}`], {
    cwd: coursePath,
    reject: false,
  });
  return result.exitCode === 0;
}

interface TreeEntry {
  mode: string;
  sha: string;
  size: number;
}

/** The directories a course file is in, nearest first. */
export function parentDirectories(file: string) {
  const directories: string[] = [];
  for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
    directories.push(dir);
  }
  return directories;
}

/** Whether a review can change this file. Symlinks can only be deleted, and submodules can't be reviewed. */
function isRegularFile(entry: TreeEntry) {
  return entry.mode === '100644' || entry.mode === '100755';
}

/**
 * List every file in a commit. Reviews can name tens of thousands of paths, more than fit in a
 * command's arguments, and listing the whole tree takes about 0.1 s for 40,000 files.
 */
async function listReviewTree(course: Pick<Course, 'path'>, commit: string) {
  const { stdout } = await execa('git', ['ls-tree', '-r', '-z', '-l', commit], {
    cwd: course.path,
  });
  const entries = new Map<string, TreeEntry>();
  for (const entry of stdout.split('\0')) {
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
      cwd: course.path,
      env: config.gitSshCommand ? { GIT_SSH_COMMAND: config.gitSshCommand } : {},
      timeout: 30_000,
    });
    // A force-push can remove the reviewed commit from the branch.
    if (!(await hasCommit(course.path, snapshot.baseCommit))) {
      throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
    }
  }
  const entries = await listReviewTree(course, snapshot.baseCommit);
  for (const { path: file } of snapshot.deletions) {
    const entry = entries.get(file);
    if (!entry) throw new HttpStatusError(400, `Deleted file does not exist: ${file}`);
    if (entry.mode === '160000') {
      throw new HttpStatusError(400, `Submodules cannot be reviewed: ${file}`);
    }
  }
  for (const { path: file } of snapshot.additions) {
    const entry = entries.get(file);
    if (entry && !isRegularFile(entry)) {
      throw new HttpStatusError(400, `Only regular files can be changed: ${file}`);
    }
  }
  return entries;
}

/** Read blobs one at a time, with one Git process instead of one per file. */
function openBlobReader(course: Pick<Course, 'path'>) {
  const git = execa('git', ['cat-file', '--batch'], {
    cwd: course.path,
    buffer: false,
    reject: false,
  });
  const output: AsyncIterator<Buffer> = git.stdout[Symbol.asyncIterator]();
  return {
    read: async ({ sha, size }: TreeEntry) => {
      git.stdin.write(`${sha}\n`);
      const header = `${sha} blob ${size}\n`;
      const chunks: Buffer[] = [];
      // Each blob is followed by a newline.
      for (let bytesLeft = header.length + size + 1; bytesLeft > 0;) {
        const { value, done } = await output.next();
        if (done) throw new Error(`Could not read blob ${sha}`);
        chunks.push(value);
        bytesLeft -= value.length;
      }
      return Buffer.concat(chunks).subarray(header.length, -1);
    },
    [Symbol.dispose]: () => {
      git.kill();
    },
  };
}

/** Read immutable Git objects (or local files in development) without changing the checkout. */
async function readReviewBase(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
): Promise<ReviewBase> {
  if (snapshot.type === 'local') return await readLocalBase(course.path, snapshot);
  const entries = await readReviewBaseTree(course, snapshot);
  const blobs = openBlobReader(course);
  return {
    sizes: new Map([...entries].map(([file, entry]) => [file, entry.size])),
    read: (file) => blobs.read(entries.get(file)!),
    [Symbol.dispose]: () => blobs[Symbol.dispose](),
  };
}

export interface ReviewDiffFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** Size of the proposed contents, or of the original contents for a deletion. */
  bytes: number;
  /** A unified diff, or `null` for binary and hidden files. */
  patch: string | null;
  /** Which limit keeps the file's contents from being shown, if any. */
  hidden: 'file-too-large' | 'diff-too-large' | 'too-many-deletions' | 'review-too-large' | null;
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

/** Build the displayed diff from the base files and proposed file contents. */
export async function createReviewDiff(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
  readAddition: DownloadedReview['readAddition'],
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
    using base = await readReviewBase(course, snapshot);
    const proposedSizes = new Map(snapshot.additions.map((file) => [file.path, file.size]));
    const showDeletions = snapshot.deletions.length <= MAX_SHOWN_DELETIONS;
    const files = [...snapshot.additions, ...snapshot.deletions].map(({ path: file }) => {
      const proposedBytes = proposedSizes.get(file);
      const originalBytes = base.sizes.get(file);
      const change: ReviewDiffFile['change'] =
        proposedBytes === undefined
          ? 'deleted'
          : originalBytes === undefined
            ? 'added'
            : 'modified';
      const largerBytes = Math.max(proposedBytes ?? 0, originalBytes ?? 0);
      const maxBytes = change === 'modified' ? MAX_EDITED_FILE_BYTES : MAX_FILE_PREVIEW_BYTES;
      let hidden: ReviewDiffFile['hidden'] = null;
      if (largerBytes > maxBytes) hidden = 'file-too-large';
      else if (change === 'deleted' && !showDeletions) hidden = 'too-many-deletions';
      return {
        path: file,
        change,
        bytes: proposedBytes ?? originalBytes ?? 0,
        largerBytes,
        hidden,
      };
    });

    // Files already past a limit are never read. Smallest first, so that a large file can't use up
    // the limit for the review.
    const bySize = files
      .filter((file) => !file.hidden)
      .sort((a, b) => a.largerBytes - b.largerBytes);
    const edits = bySize.filter((file) => file.change === 'modified');
    const others = bySize.filter((file) => file.change !== 'modified');
    // A unified diff by path, or `null` for a binary file. Files past the limits have no entry.
    const patches = new Map<string, string | null>();
    const largeDiffs = new Set<string>();
    let bytesLeft = MAX_PREVIEW_BYTES;
    // Edits most need checking, so they go first.
    for (const { path: file, change } of [...edits, ...others]) {
      const original = base.sizes.has(file) ? await base.read(file) : Buffer.alloc(0);
      const proposed = change === 'deleted' ? Buffer.alloc(0) : await buffer(readAddition(file));
      const patch =
        isBinary(original) || isBinary(proposed)
          ? null
          : createTwoFilesPatch(
              change === 'added' ? '/dev/null' : file,
              change === 'deleted' ? '/dev/null' : file,
              original.toString('utf8'),
              proposed.toString('utf8'),
              undefined,
              undefined,
              { maxEditLength: MAX_CHANGED_LINES },
            );
      const diffTooLarge = patch === undefined || (patch?.length ?? 0) > MAX_FILE_PREVIEW_BYTES;
      // Comparing a file that turns out too large to show is slow too, so it uses up the limit.
      bytesLeft -= diffTooLarge ? MAX_FILE_PREVIEW_BYTES : (patch?.length ?? 0);
      if (diffTooLarge) largeDiffs.add(file);
      if (bytesLeft < 0) break;
      if (!diffTooLarge) patches.set(file, patch);
    }

    return files.map(({ path: file, change, bytes, hidden }): ReviewDiffFile => {
      const patch = patches.get(file);
      return {
        path: file,
        change,
        bytes,
        patch: patch ?? null,
        hidden:
          patch === undefined
            ? (hidden ?? (largeDiffs.has(file) ? 'diff-too-large' : 'review-too-large'))
            : null,
        ...countChangedLines(patch ?? ''),
      };
    });
  });
}
