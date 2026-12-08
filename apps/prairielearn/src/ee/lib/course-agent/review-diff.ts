import { isUtf8 } from 'node:buffer';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import { execa } from 'execa';

import {
  MAX_REVIEW_BYTES,
  MAX_REVIEW_FILE_BYTES,
  type ReviewSnapshot,
} from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';

import type { Course } from '../../../lib/db-types.js';
import { getLockNameForCoursePath } from '../../../models/course.js';

import {
  type DiffTreeEntry,
  ensureReviewBaseCommit,
  hasCommit,
  withReviewBundle,
} from './review-bundle.js';

/**
 * Deleted files' contents are shown only when all of them fit these budgets, so a large deletion
 * (such as a vendored library or thousands of small files) doesn't send megabytes of patches or
 * thousands of parsed diffs to the browser.
 */
export const MAX_REVIEW_DISPLAYED_DELETION_BYTES = 5 * 1024 * 1024;
export const MAX_REVIEW_DISPLAYED_DELETION_FILES = 200;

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

const ZERO_SHA = '0'.repeat(40);
const DIFF_HEADER = Buffer.from('\ndiff --git ');

/** Read blob sizes for a set of object SHAs in one Git process without reading blob contents. */
async function readBlobSizes(gitDir: string, shas: string[]): Promise<Map<string, number>> {
  const unique = [...new Set(shas.filter((sha) => sha !== ZERO_SHA))];
  const sizes = new Map<string, number>();
  if (unique.length === 0) return sizes;
  const { stdout } = await execa(
    'git',
    ['-C', gitDir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    { input: `${unique.join('\n')}\n`, maxBuffer: Infinity },
  );
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [sha, type, size] = line.split(' ');
    if (type !== 'blob') throw new Error(`Expected blob for ${sha}, got ${type}`);
    sizes.set(sha, Number(size));
  }
  return sizes;
}

/** Extract the file path from a `diff --git a/<path> b/<path>` header line (with `--no-renames`). */
function parseDiffGitPath(headerLine: string): string {
  const rest = headerLine.slice('diff --git '.length);
  const half = (rest.length - 1) / 2;
  const left = rest.slice(0, half);
  const unquoted = left.startsWith('"') ? (JSON.parse(left) as string) : left;
  return unquoted.slice(2);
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

/** Split raw `git diff` output into per-file patches, returning `null` for binary or non-UTF-8 files. */
function parseGitDiff(raw: Buffer): Map<string, string | null> {
  const patches = new Map<string, string | null>();
  if (raw.length === 0) return patches;
  let start = 0;
  while (start < raw.length) {
    const next = raw.indexOf(DIFF_HEADER, start);
    const end = next === -1 ? raw.length : next + 1;
    const chunk = raw.subarray(start, end);
    const firstNewline = chunk.indexOf(0x0a);
    const headerLine = chunk
      .subarray(0, firstNewline === -1 ? chunk.length : firstNewline)
      .toString('utf8');
    const filePath = parseDiffGitPath(headerLine);
    if (!isUtf8(chunk) || chunk.includes(0)) {
      patches.set(filePath, null);
    } else {
      const text = chunk.toString('utf8');
      const hunkStart = text.indexOf('\n@@ ');
      const header = hunkStart === -1 ? text : text.slice(0, hunkStart);
      const isBinary = header.includes('\nBinary files ');
      patches.set(filePath, isBinary ? null : text);
    }
    start = end;
  }
  return patches;
}

/** Build a tree in `gitDir` from the current local files on disk for the shown review paths. */
async function buildLocalDiskTree(
  gitDir: string,
  coursePath: string,
  paths: string[],
): Promise<string> {
  if (paths.length === 0) {
    const { stdout } = await execa('git', ['-C', gitDir, 'mktree'], { input: '' });
    return stdout.trim();
  }
  const diskPaths = paths.map((filePath) => path.join(coursePath, filePath));
  const { stdout: hashed } = await execa(
    'git',
    ['-C', gitDir, 'hash-object', '-w', '--no-filters', '--stdin-paths'],
    { input: `${diskPaths.join('\n')}\n`, maxBuffer: Infinity },
  );
  const shas = hashed.trim().split('\n');
  const indexInput = paths
    .map((filePath, index) => `100644 ${shas[index]}\t${filePath}\0`)
    .join('');
  await execa('git', ['-C', gitDir, 'read-tree', '--empty']);
  await execa('git', ['-C', gitDir, 'update-index', '-z', '--index-info'], {
    input: indexInput,
    maxBuffer: Infinity,
  });
  const { stdout: tree } = await execa('git', ['-C', gitDir, 'write-tree']);
  return tree.trim();
}

async function readLocalSizes(coursePath: string, entries: DiffTreeEntry[]) {
  const sizes = new Map<string, number>();
  for (const entry of entries) {
    const stat = await lstat(path.join(coursePath, entry.path)).catch(
      (error: NodeJS.ErrnoException) => {
        // ENOTDIR: the review replaces a file on this path with a directory.
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      },
    );
    // A directory that a proposed file replaces; its files are among the deletions.
    if (!stat || stat.isDirectory()) continue;
    if (!stat.isFile()) {
      throw new HttpStatusError(400, `Course file cannot be reviewed: ${entry.path}`);
    }
    sizes.set(entry.path, stat.size);
  }
  return sizes;
}

/** Build the displayed diff directly from the review's Git bundle using native `git diff`. */
export async function createReviewDiff(
  course: Pick<Course, 'path' | 'repository' | 'branch'>,
  snapshot: ReviewSnapshot,
  bundlePath: string,
): Promise<ReviewDiffFile[]> {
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
    if (snapshot.type === 'github') {
      await ensureReviewBaseCommit(course, snapshot.baseCommit);
    }
    return withReviewBundle(course, snapshot, bundlePath, async ({ gitDir, entries }) => {
      const blobSizes = await readBlobSizes(
        gitDir,
        entries.flatMap((entry) => [
          ...(snapshot.type === 'github' && entry.status !== 'A' ? [entry.oldSha] : []),
          ...(entry.status !== 'D' ? [entry.newSha] : []),
        ]),
      );
      const localSizes =
        snapshot.type === 'local' ? await readLocalSizes(course.path, entries) : null;

      const baseSizeOf = (entry: DiffTreeEntry): number | null => {
        if (localSizes) return localSizes.get(entry.path) ?? null;
        return entry.status === 'A' ? null : (blobSizes.get(entry.oldSha) ?? null);
      };

      // Proposed contents and the originals they replace must fit the review budget.
      let total = 0;
      let deletedCount = 0;
      let deletedBytes = 0;
      for (const entry of entries) {
        const baseSize = baseSizeOf(entry);
        if (entry.status === 'D') {
          deletedCount += 1;
          deletedBytes += baseSize ?? 0;
        } else {
          const newSize = blobSizes.get(entry.newSha) ?? 0;
          if (newSize > MAX_REVIEW_FILE_BYTES || (baseSize ?? 0) > MAX_REVIEW_FILE_BYTES) {
            throw new HttpStatusError(400, `Review file is too large: ${entry.path}`);
          }
          total += newSize + (baseSize ?? 0);
        }
      }
      if (total > MAX_REVIEW_BYTES) {
        throw new HttpStatusError(400, 'Reviewed changes are too large.');
      }

      const showDeletions =
        deletedCount <= MAX_REVIEW_DISPLAYED_DELETION_FILES &&
        deletedBytes <= MAX_REVIEW_DISPLAYED_DELETION_BYTES;

      let baseTree: string;
      if (snapshot.type === 'github') {
        baseTree = snapshot.baseCommit;
      } else {
        const diskPaths = entries
          .filter((entry) => (entry.status !== 'D' || showDeletions) && localSizes!.has(entry.path))
          .map((entry) => entry.path);
        baseTree = await buildLocalDiskTree(gitDir, course.path, diskPaths);
      }

      const { stdout } = await execa(
        'git',
        [
          '-C',
          gitDir,
          '-c',
          'core.quotePath=false',
          'diff',
          '--no-renames',
          '--no-ext-diff',
          '--no-color',
          '-U3',
          ...(showDeletions ? [] : ['--diff-filter=AM']),
          baseTree,
          snapshot.commit,
        ],
        { encoding: 'buffer', stripFinalNewline: false, maxBuffer: Infinity },
      );
      const patches = parseGitDiff(Buffer.from(stdout));

      return entries.map((entry): ReviewDiffFile => {
        const baseSize = baseSizeOf(entry);
        const change: ReviewDiffFile['change'] =
          entry.status === 'D' ? 'deleted' : baseSize === null ? 'added' : 'modified';
        const bytes = entry.status === 'D' ? (baseSize ?? 0) : (blobSizes.get(entry.newSha) ?? 0);
        if (entry.status === 'D' && !showDeletions) {
          return {
            path: entry.path,
            change,
            bytes,
            patch: null,
            hidden: true,
            additions: 0,
            deletions: 0,
          };
        }
        const rawPatch = patches.get(entry.path);
        const patch =
          rawPatch === undefined
            ? // Empty or unchanged file (e.g. a local file that already matches disk).
              `diff --git a/${entry.path} b/${entry.path}\n`
            : rawPatch;
        return {
          path: entry.path,
          change,
          bytes,
          patch,
          hidden: false,
          ...(patch === null ? { additions: 0, deletions: 0 } : countChangedLines(patch)),
        };
      });
    });
  });
}
