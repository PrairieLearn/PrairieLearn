import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { applyPatch } from 'diff';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReviewConflicts } from './review-conflicts.js';
import {
  MAX_REVIEW_DISPLAYED_DELETION_BYTES,
  MAX_REVIEW_DISPLAYED_DELETION_FILES,
  createReviewDiff,
  createReviewDiffFile,
} from './review-diff.js';

const base64 = (text: string) => Buffer.from(text).toString('base64');
const base = (text: string) => ({ size: text.length, contents: Buffer.from(text) });

describe('createReviewDiffFile', () => {
  it('diffs added, modified, and deleted text files', () => {
    const added = createReviewDiffFile('a.txt', null, base64('new\n'));
    expect(added).toMatchObject({ path: 'a.txt', change: 'added', bytes: 4 });
    expect(added.patch).toContain('--- /dev/null\n+++ a.txt');
    expect(added.patch).toContain('+new');

    const modified = createReviewDiffFile('b.txt', base('old\n'), base64('new\n'));
    expect(modified).toMatchObject({ change: 'modified', bytes: 4 });
    expect(modified.patch).toContain('-old\n+new');

    const deleted = createReviewDiffFile('c.txt', base('gone!\n'), undefined);
    expect(deleted).toMatchObject({ change: 'deleted', bytes: 6 });
    expect(deleted.patch).toContain('--- c.txt\n+++ /dev/null');
  });

  it('counts added and removed lines without counting the file headers', () => {
    expect(createReviewDiffFile('a.txt', null, base64('++ one\n-- two\n'))).toMatchObject({
      additions: 2,
      deletions: 0,
    });
    expect(
      createReviewDiffFile('b.txt', base('keep\nold\ngone\n'), base64('keep\nnew\n')),
    ).toMatchObject({ additions: 1, deletions: 2 });
    expect(createReviewDiffFile('c.txt', base('gone!\n'), undefined)).toMatchObject({
      additions: 0,
      deletions: 1,
    });
  });

  it('shows a complete replacement after the review runs out of comparison time', () => {
    const old = 'unchanged\n' + 'old\n'.repeat(20) + 'end';
    const next = 'unchanged\n' + 'new\n'.repeat(20);
    const file = createReviewDiffFile('data.csv', base(old), base64(next), Date.now());
    expect(file).toMatchObject({ change: 'modified', additions: 21, deletions: 22 });
    expect(applyPatch(old, file.patch!)).toBe(next);
  });

  it('still shows small edits after an earlier file exhausted the comparison budget', () => {
    const prefix = 'unchanged\n'.repeat(1000);
    const file = createReviewDiffFile(
      'data.csv',
      base(prefix + 'old'),
      base64(prefix + 'new'),
      Date.now(),
    );
    expect(file).toMatchObject({ additions: 1, deletions: 1 });
  });

  it('omits the patch when either side is binary', () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    expect(createReviewDiffFile('a.png', null, image.toString('base64'))).toEqual({
      path: 'a.png',
      change: 'added',
      bytes: 6,
      patch: null,
      hidden: false,
      additions: 0,
      deletions: 0,
    });
    expect(
      createReviewDiffFile('b.txt', { size: image.length, contents: image }, base64('text\n')),
    ).toMatchObject({
      change: 'modified',
      patch: null,
    });
  });
});

describe('GitHub reviews', () => {
  let directory: string;
  const git = async (args: string[], input?: string) =>
    (await execa('git', args, { cwd: directory, input })).stdout;

  /** Commit files with Git plumbing, which can also commit a symlink with any target. */
  async function commit(
    files: Record<string, { contents: string; mode?: string }>,
    parent?: string,
  ) {
    const blobs = new Map<string, string>();
    const lines: string[] = [];
    for (const [file, { contents, mode = '100644' }] of Object.entries(files)) {
      let blob = blobs.get(contents);
      if (!blob) {
        blob = await git(['hash-object', '-w', '--stdin'], contents);
        blobs.set(contents, blob);
      }
      lines.push(`${mode} ${blob}\t${file}\0`);
    }
    await execa('git', ['read-tree', '--empty'], { cwd: directory });
    await git(['update-index', '-z', '--index-info'], lines.join(''));
    const tree = await git(['write-tree']);
    return await git(['commit-tree', tree, '-m', 'Commit', ...(parent ? ['-p', parent] : [])]);
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'pl-review-diff-'));
    await git(['init', '--initial-branch=main']);
    await git(['config', 'user.name', 'Test']);
    await git(['config', 'user.email', 'test@example.com']);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('diffs executable files, and shows large deletions without contents', async () => {
    const large = 'x'.repeat(MAX_REVIEW_DISPLAYED_DELETION_BYTES + 1);
    const baseCommit = await commit({
      'large.js': { contents: large },
      'run.sh': { contents: 'echo old\n', mode: '100755' },
    });
    const course = { path: directory, repository: null, branch: 'main' };
    const snapshot = {
      type: 'github' as const,
      repository: 'PrairieLearn/course',
      branch: 'main',
      baseCommit,
      additions: [{ path: 'run.sh', contents: base64('echo new\n') }],
      deletions: [{ path: 'large.js' }],
    };
    const files = await createReviewDiff(course, snapshot);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ path: 'run.sh', change: 'modified', hidden: false });
    expect(files[0].patch).toContain('-echo old\n+echo new');
    // The deletions total more than the display budget, so none of their contents are read.
    expect(files[1]).toMatchObject({
      path: 'large.js',
      change: 'deleted',
      bytes: large.length,
      patch: null,
      hidden: true,
    });
  });

  it('hides deletion contents when deleting more files than the display count limit', async () => {
    const deletedCount = MAX_REVIEW_DISPLAYED_DELETION_FILES + 1;
    const filesToCommit = Object.fromEntries(
      Array.from({ length: deletedCount }, (_, i) => [`dir/${i}.txt`, { contents: 'x' }]),
    );
    const baseCommit = await commit(filesToCommit);
    const course = { path: directory, repository: null, branch: 'main' };
    const snapshot = {
      type: 'github' as const,
      repository: 'PrairieLearn/course',
      branch: 'main',
      baseCommit,
      additions: [],
      deletions: Object.keys(filesToCommit).map((file) => ({ path: file })),
    };
    const files = await createReviewDiff(course, snapshot);
    expect(files).toHaveLength(deletedCount);
    expect(files.every((file) => file.hidden && file.patch === null && file.bytes === 1)).toBe(
      true,
    );
  });

  it('refuses to write through a file that became a symlink with the same blob ID', async () => {
    const baseCommit = await commit({ 'a.txt': { contents: 'target' } });
    const head = await commit({ 'a.txt': { contents: 'target', mode: '120000' } }, baseCommit);
    await git(['reset', '--hard', head]);
    const course = { path: directory, repository: null, branch: 'main' };
    const snapshot = {
      type: 'github' as const,
      repository: 'PrairieLearn/course',
      branch: 'main',
      baseCommit,
      additions: [{ path: 'a.txt', contents: base64('new') }],
      deletions: [],
    };
    const job = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(checkReviewConflicts(course, snapshot, job)).rejects.toThrow(
      "Course files became symlinks or submodules since this proposal, and reviews can't write to them: a.txt.",
    );
  });

  it('detects conflicts and symlink ancestors across file/directory replacements', async () => {
    const baseCommit = await commit({ 'dir/a.txt': { contents: 'a' } });
    const head = await commit(
      {
        'dir/a.txt': { contents: 'a' },
        'dir/b.txt': { contents: 'added upstream' },
        'dir/week\\2.txt': { contents: 'not a valid review path' },
        link: { contents: '/outside', mode: '120000' },
        existing: { contents: 'file upstream' },
      },
      baseCommit,
    );
    await git(['reset', '--hard', head]);
    const course = { path: directory, repository: null, branch: 'main' };

    // The Worker rejects backslashes in conflict paths. Report the reviewed directory instead.
    const replaceDirJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(
        course,
        {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: [{ path: 'dir', contents: base64('now a file') }],
          deletions: [{ path: 'dir/a.txt' }],
        },
        replaceDirJob,
      ),
    ).rejects.toThrow('Course files changed since this proposal: dir/b.txt, dir.');
    expect(replaceDirJob.data.courseAgentConflict).toEqual({ paths: ['dir/b.txt', 'dir'] });

    // Writing inside a path whose ancestor became a symlink must be refused.
    const symlinkAncestorJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(
        course,
        {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: [{ path: 'link/new.txt', contents: base64('evil') }],
          deletions: [],
        },
        symlinkAncestorJob,
      ),
    ).rejects.toThrow(
      "Course files became symlinks or submodules since this proposal, and reviews can't write to them: link.",
    );

    // Writing inside a path that became a regular file upstream must conflict on that file.
    const fileAncestorJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(
        course,
        {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: [{ path: 'existing/child.txt', contents: base64('child') }],
          deletions: [],
        },
        fileAncestorJob,
      ),
    ).rejects.toThrow('Course files changed since this proposal: existing.');
  });
});
