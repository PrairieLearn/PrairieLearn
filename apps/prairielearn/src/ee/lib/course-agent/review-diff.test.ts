import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReviewConflicts } from './review-conflicts.js';
import {
  MAX_EDITED_FILE_BYTES,
  MAX_FILE_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES,
  createReviewDiff,
} from './review-diff.js';

describe('GitHub reviews', () => {
  let directory: string;
  const git = async (args: string[], input?: string | Buffer) =>
    (await execa('git', args, { cwd: directory, input })).stdout;

  /** Commit files with Git plumbing, which can also commit a symlink with any target. */
  async function commit(
    files: Record<string, { contents: string | Buffer; mode?: string }>,
    parent?: string,
  ) {
    const blobs = new Map<string | Buffer, string>();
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

  /** The displayed diff by path for changing the `original` files; `null` deletes one. */
  async function diff(
    original: Record<string, string | Buffer>,
    proposed: Record<string, string | Buffer | null>,
  ) {
    const baseCommit = await commit(
      Object.fromEntries(
        // Executable files can be reviewed too.
        Object.entries(original).map(([file, contents]) => [file, { contents, mode: '100755' }]),
      ),
    );
    const contents = new Map<string, Buffer>();
    const deletions: { path: string }[] = [];
    for (const [file, data] of Object.entries(proposed)) {
      if (data === null) deletions.push({ path: file });
      else contents.set(file, Buffer.from(data));
    }
    const files = await createReviewDiff(
      { path: directory, repository: null, branch: 'main' },
      {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'main',
        baseCommit,
        additions: [...contents].map(([file, data]) => ({ path: file, size: data.length })),
        deletions,
      },
      (file) => {
        const data = contents.get(file)!;
        // Larger files are never read, however few of their lines changed.
        expect(data.length).toBeLessThanOrEqual(MAX_EDITED_FILE_BYTES);
        return Readable.from([data]);
      },
    );
    return Object.fromEntries(files.map((file) => [file.path, file]));
  }

  it('shows added, edited, deleted, and binary files with their line counts', async () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const files = await diff(
      { 'edited.sh': 'keep\nold\ngone\n', 'deleted.txt': 'gone!\n', 'icon.png': image },
      {
        // Lines that look like a patch's file headers still count.
        'added.txt': '++ one\n-- two\n',
        'edited.sh': 'keep\nnew\n',
        'icon.png': 'text\n',
        'photo.png': image,
        'deleted.txt': null,
      },
    );
    expect(files).toEqual({
      'added.txt': {
        path: 'added.txt',
        change: 'added',
        bytes: 14,
        patch: expect.stringContaining('--- /dev/null\n+++ added.txt'),
        hidden: false,
        additions: 2,
        deletions: 0,
      },
      'edited.sh': expect.objectContaining({
        change: 'modified',
        patch: expect.stringContaining('-old\n-gone\n+new'),
        additions: 1,
        deletions: 2,
      }),
      'icon.png': expect.objectContaining({ change: 'modified', patch: null, hidden: false }),
      'photo.png': expect.objectContaining({ change: 'added', patch: null, hidden: false }),
      'deleted.txt': expect.objectContaining({
        change: 'deleted',
        bytes: 6,
        patch: expect.stringContaining('--- deleted.txt\n+++ /dev/null'),
        additions: 0,
        deletions: 1,
      }),
    });
  });

  it('lists files too large to show, and still shows small edits next to them', async () => {
    const rows = (count: number, value: string) =>
      Array.from({ length: count }, (_, index) => `${value} ${index}\n`).join('');
    const data = rows(400_000, 'row');
    const large = 'x'.repeat(MAX_FILE_PREVIEW_BYTES + 1);
    const huge = rows(500_000, 'row');
    const files = await diff(
      {
        'data.csv': data,
        'huge.csv': huge,
        'rewritten.csv': rows(20_000, 'old'),
        'vendored.js': large,
      },
      {
        'data.csv': `${data}last\n`,
        'huge.csv': `${huge}last\n`,
        'rewritten.csv': rows(20_000, 'new'),
        'notes.txt': large,
        'vendored.js': null,
      },
    );
    expect(files['data.csv']).toMatchObject({ hidden: false, additions: 1, deletions: 0 });
    for (const file of ['huge.csv', 'rewritten.csv', 'notes.txt', 'vendored.js']) {
      expect(files[file]).toMatchObject({ patch: null, hidden: true, additions: 0, deletions: 0 });
    }
    expect(files['vendored.js'].bytes).toBe(large.length);
  });

  it('stops showing added files once a review is too large, after showing its edits', async () => {
    const contents = `${'x'.repeat(99)}\n`.repeat(1000);
    const count = Math.ceil(MAX_PREVIEW_BYTES / contents.length) + 1;
    const added = Array.from({ length: count }, (_, index) => [`new/${index}.txt`, contents]);
    const files = await diff(
      { 'question.html': 'old', 'image.png': Buffer.alloc(1) },
      {
        ...Object.fromEntries(added),
        'question.html': 'new',
        // Shows no lines, so it must not count toward the limit.
        'image.png': Buffer.alloc(MAX_PREVIEW_BYTES),
      },
    );
    expect(files['new/0.txt'].hidden).toBe(false);
    expect(files[`new/${count - 1}.txt`].hidden).toBe(true);
    expect(files['question.html'].hidden).toBe(false);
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
      additions: [{ path: 'a.txt', size: 3 }],
      deletions: [],
    };
    const job = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(checkReviewConflicts(course, snapshot, job)).rejects.toThrow(
      "Course files became symlinks or submodules since this proposal, and reviews can't write to them: a.txt.",
    );
    await expect(
      checkReviewConflicts(course, { ...snapshot, baseCommit: head }, job),
    ).rejects.toThrow('Only regular files can be changed: a.txt');
  });

  it('detects conflicts and symlink ancestors across file/directory replacements', async () => {
    const baseCommit = await commit({ 'dir/a.txt': { contents: 'a' } });
    const head = await commit(
      {
        'dir/a.txt': { contents: 'a' },
        'dir/b.txt': { contents: 'added upstream' },
        link: { contents: '/outside', mode: '120000' },
        existing: { contents: 'file upstream' },
      },
      baseCommit,
    );
    await git(['reset', '--hard', head]);
    const course = { path: directory, repository: null, branch: 'main' };

    // Replacing dir/ with a file must conflict on newly committed dir/b.txt instead of wiping it.
    const replaceDirJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(
        course,
        {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: [{ path: 'dir', size: 10 }],
          deletions: [{ path: 'dir/a.txt' }],
        },
        replaceDirJob,
      ),
    ).rejects.toThrow('Course files changed since this proposal: dir/b.txt.');
    expect(replaceDirJob.data.courseAgentConflict).toEqual({ paths: ['dir/b.txt'] });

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
          additions: [{ path: 'link/new.txt', size: 4 }],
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
          additions: [{ path: 'existing/child.txt', size: 5 }],
          deletions: [],
        },
        fileAncestorJob,
      ),
    ).rejects.toThrow('Course files changed since this proposal: existing.');
  });
});
