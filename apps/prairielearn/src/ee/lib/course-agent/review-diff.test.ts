import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReviewConflicts } from './review-conflicts.js';
import { createReviewDiff } from './review-diff.js';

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
        snapshot: {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: [...contents].map(([file, data]) => ({ path: file, size: data.length })),
          deletions,
        },
        async *read(file) {
          yield contents.get(file)!;
        },
        close: async () => {},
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

  it('shows edits first, and only lists files past the limits', async () => {
    const rows = (count: number, value: string) =>
      Array.from({ length: count }, (_, index) => `${value} ${index}\n`).join('');
    const vendored = rows(200_000, 'row');
    const almostFull = `${'x'.repeat(99)}\n`.repeat(10_000);
    const files = await diff(
      { 'rewritten.csv': rows(20_000, 'old'), 'typo.html': 'a\n', 'vendored.js': vendored },
      {
        // Comparing these takes too long, which must not hide the small edit after it.
        'rewritten.csv': rows(20_000, 'new'),
        'typo.html': 'a\nb\n',
        'vendored.js': null,
        ...Object.fromEntries(
          Array.from({ length: 16 }, (_, index) => [`new/${index}.txt`, almostFull]),
        ),
      },
    );
    expect(files['typo.html']).toMatchObject({ hidden: false, additions: 1, deletions: 0 });
    expect(files['new/0.txt'].hidden).toBe(false);
    for (const file of ['rewritten.csv', 'vendored.js', 'new/15.txt']) {
      expect(files[file]).toMatchObject({ patch: null, hidden: true, additions: 0, deletions: 0 });
    }
    expect(files['vendored.js'].bytes).toBe(vendored.length);
  });

  it('reports files that changed since the review, and symlinks it would write through', async () => {
    const baseCommit = await commit({
      'edited.txt': { contents: 'a' },
      'same.txt': { contents: 'a' },
      'linked.txt': { contents: 'target' },
      replaced: { contents: 'a' },
    });
    const head = await commit(
      {
        'edited.txt': { contents: 'b' },
        'same.txt': { contents: 'a' },
        // A symlink to "target" has the same blob ID as a file that contains "target".
        'linked.txt': { contents: 'target', mode: '120000' },
        replaced: { contents: 'a' },
        link: { contents: 'elsewhere', mode: '120000' },
        'unrelated.txt': { contents: 'new' },
      },
      baseCommit,
    );
    await git(['reset', '--hard', head]);
    const check = async (additions: string[], deletions: string[]) => {
      const job = { data: {} as Record<string, unknown> } as ServerJob;
      await checkReviewConflicts(
        { path: directory, repository: null, branch: 'main' },
        {
          type: 'github',
          repository: 'PrairieLearn/course',
          branch: 'main',
          baseCommit,
          additions: additions.map((file) => ({ path: file, size: 1 })),
          deletions: deletions.map((file) => ({ path: file })),
        },
        job,
      ).catch(() => {});
      return job.data.courseAgentConflict;
    };
    expect(
      await check(['edited.txt', 'linked.txt', 'link/new.txt', 'same.txt'], ['replaced']),
    ).toEqual({ paths: ['edited.txt', 'linked.txt', 'link'] });
    // A folder can replace a file that the review deletes.
    expect(await check(['replaced/new.txt', 'same.txt'], ['replaced'])).toBeUndefined();
  });
});
