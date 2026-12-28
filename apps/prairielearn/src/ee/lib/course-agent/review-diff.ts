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

// What a review shows, counting each file before and after the change. Files past these limits are
// listed without their contents, and are still saved if approved.
const MAX_PREVIEW_FILE_BYTES = 1024 * 1024;
const MAX_PREVIEW_BYTES = 15 * 1024 * 1024;
// Comparing blocks other requests, and an edit that rewrites thousands of lines can take 20 seconds.
const MAX_COMPARE_MS = 1000;

/** The files a review started from. */
interface ReviewBase {
  sizes: Map<string, number>;
  read: (paths: string[]) => Promise<Buffer[]>;
}

/** Local development reviews compare against, and then overwrite, the files on disk. */
async function readLocalBase(coursePath: string, snapshot: ReviewSnapshot): Promise<ReviewBase> {
  const sizes = new Map<string, number>();
  for (const { path: file } of [...snapshot.additions, ...snapshot.deletions]) {
    const stat = await lstat(path.join(coursePath, file)).catch((error: NodeJS.ErrnoException) => {
      // ENOTDIR: a folder replaces a file on this path.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (stat?.isFile()) sizes.set(file, stat.size);
  }
  return {
    sizes,
    read: (files) => Promise.all(files.map((file) => readFile(path.join(coursePath, file)))),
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

/** Lists every file in a commit, since a review can have more paths than fit in a command. */
export async function listCommitFiles(coursePath: string, commit: string) {
  const { stdout } = await execa('git', ['ls-tree', '-r', '-z', '-l', commit], { cwd: coursePath });
  const entries = new Map<string, TreeEntry>();
  for (const entry of stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , sha, size] = entry.slice(0, tab).split(/\s+/);
    entries.set(entry.slice(tab + 1), { mode, sha, size: Number(size) || 0 });
  }
  return entries;
}

/** Lists the files a GitHub review started from, after checking that the review applies to them. */
export async function listReviewBaseFiles(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: Extract<ReviewSnapshot, { type: 'github' }>,
) {
  if (!(await hasCommit(course.path, snapshot.baseCommit))) {
    await execa('git', ['fetch', '--', course.repository!, course.branch], {
      cwd: course.path,
      env: {
        ...process.env,
        ...(config.gitSshCommand ? { GIT_SSH_COMMAND: config.gitSshCommand } : {}),
      },
      timeout: 30_000,
    });
    // A force-push can remove the reviewed commit from the branch.
    if (!(await hasCommit(course.path, snapshot.baseCommit))) {
      throw new HttpStatusError(409, 'The reviewed version is no longer in the course repository.');
    }
  }
  const entries = await listCommitFiles(course.path, snapshot.baseCommit);
  for (const { path: file } of snapshot.deletions) {
    const mode = entries.get(file)?.mode;
    if (!mode) throw new HttpStatusError(400, `Deleted file does not exist: ${file}`);
    if (mode === '160000') throw new HttpStatusError(400, `Submodules are not supported: ${file}`);
  }
  for (const { path: file } of snapshot.additions) {
    const mode = entries.get(file)?.mode;
    if (mode && mode !== '100644' && mode !== '100755') {
      throw new HttpStatusError(400, `Only regular files can be changed: ${file}`);
    }
  }
  return entries;
}

/** Reads files from Git's object store with one command. */
async function readBlobs(coursePath: string, entries: TreeEntry[]) {
  if (entries.length === 0) return [];
  const { stdout } = await execa('git', ['cat-file', '--batch'], {
    cwd: coursePath,
    input: entries.map(({ sha }) => `${sha}\n`).join(''),
    encoding: 'buffer',
    stripFinalNewline: false,
  });
  const bytes = Buffer.from(stdout);
  let offset = 0;
  // Each blob follows a line with its ID and size, and is followed by a newline.
  return entries.map(({ size }) => {
    const start = bytes.indexOf('\n', offset) + 1;
    offset = start + size + 1;
    return bytes.subarray(start, start + size);
  });
}

async function readReviewBase(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
): Promise<ReviewBase> {
  if (snapshot.type === 'local') return await readLocalBase(course.path, snapshot);
  const entries = await listReviewBaseFiles(course, snapshot);
  return {
    sizes: new Map([...entries].map(([file, { size }]) => [file, size])),
    read: (files) =>
      readBlobs(
        course.path,
        files.map((file) => entries.get(file)!),
      ),
  };
}

export interface ReviewDiffFile {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  /** Size of the proposed contents, or of the original contents for a deletion. */
  bytes: number;
  /** A unified diff, or `null` for binary and hidden files. */
  patch: string | null;
  /** Whether the file is past the preview limits, so its contents are left out. */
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

function createPatch(
  { path: file, change }: Pick<ReviewDiffFile, 'path' | 'change'>,
  original: Buffer,
  proposed: Buffer,
  timeout: number,
) {
  if ([original, proposed].some((data) => data.includes(0) || !isUtf8(data))) return null;
  return createTwoFilesPatch(
    change === 'added' ? '/dev/null' : file,
    change === 'deleted' ? '/dev/null' : file,
    original.toString('utf8'),
    proposed.toString('utf8'),
    undefined,
    undefined,
    { timeout },
  );
}

interface ReviewedFile {
  path: string;
  change: ReviewDiffFile['change'];
  oldBytes: number;
  newBytes: number;
}

/** Chooses the files to show: edits first, since they need the most checking, then the smallest. */
function chooseShownFiles(files: ReviewedFile[]) {
  const shown: ReviewedFile[] = [];
  let bytesLeft = MAX_PREVIEW_BYTES;
  const smallestFirst = files
    .filter((file) => Math.max(file.oldBytes, file.newBytes) <= MAX_PREVIEW_FILE_BYTES)
    .sort((a, b) => a.oldBytes + a.newBytes - (b.oldBytes + b.newBytes));
  for (const file of [
    ...smallestFirst.filter(({ change }) => change === 'modified'),
    ...smallestFirst.filter(({ change }) => change !== 'modified'),
  ]) {
    const bytes = file.oldBytes + file.newBytes;
    if (bytes > bytesLeft) continue;
    bytesLeft -= bytes;
    shown.push(file);
  }
  return shown;
}

/** Build the displayed diff from the base files and proposed file contents. */
export async function createReviewDiff(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  { snapshot, read }: DownloadedReview,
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
    const base = await readReviewBase(course, snapshot);
    const files = [
      ...snapshot.additions.map(({ path: file, size }) => ({
        path: file,
        change: base.sizes.has(file) ? ('modified' as const) : ('added' as const),
        oldBytes: base.sizes.get(file) ?? 0,
        newBytes: size,
      })),
      ...snapshot.deletions.map(({ path: file }) => ({
        path: file,
        change: 'deleted' as const,
        oldBytes: base.sizes.get(file) ?? 0,
        newBytes: 0,
      })),
    ];
    const shown = chooseShownFiles(files);
    const shownOriginals = shown.map((file) => file.path).filter((file) => base.sizes.has(file));
    const originalContents = await base.read(shownOriginals);
    const originals = new Map(shownOriginals.map((file, index) => [file, originalContents[index]]));
    const contents = new Map<string, Buffer>();
    for (const { path: file, change } of shown) {
      if (change !== 'deleted') contents.set(file, await buffer(read(file)));
    }

    const empty = Buffer.alloc(0);
    let msLeft = MAX_COMPARE_MS;
    const patches = new Map<string, string | null | undefined>();
    for (const file of shown) {
      const start = performance.now();
      const patch = createPatch(
        file,
        originals.get(file.path) ?? empty,
        contents.get(file.path) ?? empty,
        // Only edits have lines to match.
        file.change === 'modified' ? msLeft : Infinity,
      );
      if (file.change === 'modified') msLeft -= performance.now() - start;
      patches.set(file.path, patch);
    }
    return files.map((file): ReviewDiffFile => {
      // No patch means the file is past the limits, or there was no time to finish comparing it.
      const patch = patches.get(file.path);
      return {
        path: file.path,
        change: file.change,
        bytes: file.change === 'deleted' ? file.oldBytes : file.newBytes,
        patch: patch ?? null,
        hidden: patch === undefined,
        ...countChangedLines(patch ?? ''),
      };
    });
  });
}
