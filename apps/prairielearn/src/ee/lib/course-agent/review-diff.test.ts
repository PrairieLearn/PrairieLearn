import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReplacedDirectories, checkReviewConflicts } from './review-conflicts.js';
import {
  MAX_EDITED_FILE_BYTES,
  MAX_FILE_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES,
  MAX_SHOWN_DELETIONS,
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
        hidden: null,
        additions: 2,
        deletions: 0,
      },
      'edited.sh': expect.objectContaining({
        change: 'modified',
        patch: expect.stringContaining('-old\n-gone\n+new'),
        additions: 1,
        deletions: 2,
      }),
      'icon.png': expect.objectContaining({ change: 'modified', patch: null, hidden: null }),
      'photo.png': expect.objectContaining({ change: 'added', patch: null, hidden: null }),
      'deleted.txt': expect.objectContaining({
        change: 'deleted',
        bytes: 6,
        patch: expect.stringContaining('--- deleted.txt\n+++ /dev/null'),
        additions: 0,
        deletions: 1,
      }),
    });
  });

  const rows = (count: number, value: string) =>
    Array.from({ length: count }, (_, index) => `${value} ${index}\n`).join('');

  it('shows a small edit to a 4 MB data file', async () => {
    const data = rows(400_000, 'row');
    const files = await diff({ 'data.csv': data }, { 'data.csv': `${data}last\n` });
    expect(files['data.csv']).toMatchObject({ hidden: null, additions: 1, deletions: 0 });
  });

  it('says why it lists a file without its lines', async () => {
    const large = 'x'.repeat(MAX_FILE_PREVIEW_BYTES + 1);
    const huge = 'x'.repeat(MAX_EDITED_FILE_BYTES);
    const files = await diff(
      { 'edited.csv': huge, 'rewritten.csv': rows(20_000, 'old'), 'deleted.js': large },
      {
        'edited.csv': `${huge}x`,
        // Small enough to show, but with too many changed lines.
        'rewritten.csv': rows(20_000, 'new'),
        'added.txt': large,
        'deleted.js': null,
      },
    );
    for (const [file, hidden] of [
      ['edited.csv', 'file-too-large'],
      ['rewritten.csv', 'diff-too-large'],
      ['added.txt', 'file-too-large'],
      ['deleted.js', 'file-too-large'],
    ]) {
      expect(files[file]).toMatchObject({ patch: null, hidden, additions: 0, deletions: 0 });
    }
    expect(files['deleted.js'].bytes).toBe(large.length);
  });

  it('lists a large deletion without its contents, and still shows an edit next to it', async () => {
    const library = Array.from(
      { length: MAX_SHOWN_DELETIONS + 1 },
      (_, index) => `lib/${index}.js`,
    );
    const files = await diff(
      { 'question.html': 'old', ...Object.fromEntries(library.map((file) => [file, 'code'])) },
      { 'question.html': 'new', ...Object.fromEntries(library.map((file) => [file, null])) },
    );
    expect(files['lib/0.js']).toMatchObject({
      change: 'deleted',
      bytes: 4,
      hidden: 'too-many-deletions',
    });
    expect(files['question.html'].hidden).toBeNull();
  });

  it('shows edits and then added files in order, until the review is too large', async () => {
    // Two bytes per letter, since the limit counts bytes.
    const contents = `${'é'.repeat(99)}\n`.repeat(1000);
    const count = Math.ceil(MAX_PREVIEW_BYTES / Buffer.byteLength(contents)) + 1;
    const added = Array.from({ length: count }, (_, index) => [`new/${index}.txt`, contents]);
    const files = await diff(
      { 'question.html': 'old', 'image.png': Buffer.alloc(1) },
      {
        ...Object.fromEntries(added),
        // Would still fit, but no file is shown once the limit is reached.
        'new/small.txt': 'small',
        'question.html': 'new',
        // Shows no lines, so it doesn't count toward the limit.
        'image.png': Buffer.alloc(MAX_PREVIEW_BYTES),
      },
    );
    expect(Object.keys(files).slice(0, 3)).toEqual(['question.html', 'image.png', 'new/0.txt']);
    const hidden = Object.values(files).map((file) => file.hidden);
    const firstHidden = hidden.indexOf('review-too-large');
    expect(firstHidden).toBeGreaterThan(2);
    expect(new Set(hidden.slice(0, firstHidden))).toEqual(new Set([null]));
    expect(new Set(hidden.slice(firstHidden))).toEqual(new Set(['review-too-large']));
  });

  describe('conflicts with a colleague', () => {
    /** Checks a review of the `before` files, after a colleague's push turned them into `after`. */
    async function checkConflicts(
      before: Parameters<typeof commit>[0],
      after: Parameters<typeof commit>[0],
      { additions = [], deletions = [] }: { additions?: string[]; deletions?: string[] },
    ) {
      const baseCommit = await commit(before);
      await git(['reset', '--hard', await commit(after, baseCommit)]);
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
      );
    }

    it('refuses to replace a folder that a colleague just added a file to', async () => {
      const before = { 'notes/a.txt': { contents: 'a' } };
      const after = { ...before, 'notes/b.txt': { contents: "a colleague's file" } };
      await expect(
        checkConflicts(before, after, { additions: ['notes'], deletions: ['notes/a.txt'] }),
      ).rejects.toThrow('Course files changed since this proposal: notes/b.txt.');
    });

    it('refuses to replace a folder on a local server that holds a file outside the review', async () => {
      const save = () =>
        checkReplacedDirectories(
          { path: directory },
          {
            type: 'local',
            additions: [{ path: 'notes', size: 1 }],
            deletions: [{ path: 'notes/week1/a.txt' }],
          },
        );
      await mkdir(path.join(directory, 'notes/week1'), { recursive: true });
      await writeFile(path.join(directory, 'notes/week1/a.txt'), 'a');
      await save();
      await writeFile(path.join(directory, 'notes/week1/b.txt'), 'b');
      await expect(save()).rejects.toThrow('notes/week1/b.txt is not in the reviewed changes');
    });

    it('refuses to write into a folder that a colleague just replaced with a file', async () => {
      const before = { 'notes/a.txt': { contents: 'a' } };
      const after = { notes: { contents: "a colleague's file" } };
      await expect(checkConflicts(before, after, { additions: ['notes/b.txt'] })).rejects.toThrow(
        'Course files changed since this proposal: notes.',
      );
    });

    it('refuses to write to a symlink, or through one a colleague just added', async () => {
      const link = { contents: '/outside', mode: '120000' };
      // Its contents are the same as the file's, so only the mode shows the change.
      await expect(
        checkConflicts({ file: { contents: '/outside' } }, { file: link }, { additions: ['file'] }),
      ).rejects.toThrow('Course files changed since this proposal: file.');
      await expect(
        checkConflicts(
          { file: { contents: 'a' } },
          { folder: link },
          { additions: ['folder/new.txt'] },
        ),
      ).rejects.toThrow('Course files changed since this proposal: folder.');
      await expect(checkConflicts({ link }, { link }, { additions: ['link'] })).rejects.toThrow(
        'Only regular files can be changed: link',
      );
    });
  });
});
