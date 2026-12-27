import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { describe, expect, it } from 'vitest';

import { createReviewDiff, createReviewDiffFile } from './review-diff.js';

const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('createReviewDiffFile', () => {
  it('diffs added, modified, and deleted text files', () => {
    const added = createReviewDiffFile('a.txt', null, base64('new\n'));
    expect(added).toMatchObject({ path: 'a.txt', change: 'added', bytes: 4 });
    expect(added.patch).toContain('--- /dev/null\n+++ a.txt');
    expect(added.patch).toContain('+new');

    const modified = createReviewDiffFile('b.txt', Buffer.from('old\n'), base64('new\n'));
    expect(modified).toMatchObject({ change: 'modified', bytes: 4 });
    expect(modified.patch).toContain('-old\n+new');

    const deleted = createReviewDiffFile('c.txt', Buffer.from('gone!\n'), undefined);
    expect(deleted).toMatchObject({ change: 'deleted', bytes: 6 });
    expect(deleted.patch).toContain('--- c.txt\n+++ /dev/null');
  });

  it('counts added and removed lines without counting the file headers', () => {
    expect(createReviewDiffFile('a.txt', null, base64('++ one\n-- two\n'))).toMatchObject({
      additions: 2,
      deletions: 0,
    });
    expect(
      createReviewDiffFile('b.txt', Buffer.from('keep\nold\ngone\n'), base64('keep\nnew\n')),
    ).toMatchObject({ additions: 1, deletions: 2 });
    expect(createReviewDiffFile('c.txt', Buffer.from('gone!\n'), undefined)).toMatchObject({
      additions: 0,
      deletions: 1,
    });
  });

  it('omits the patch when either side is binary', () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    expect(createReviewDiffFile('a.png', null, image.toString('base64'))).toEqual({
      path: 'a.png',
      change: 'added',
      bytes: 6,
      patch: null,
      omitted: 'binary',
      additions: 0,
      deletions: 0,
    });
    expect(createReviewDiffFile('b.txt', image, base64('text\n'))).toMatchObject({
      change: 'modified',
      patch: null,
    });
  });
});

it('limits generated UTF-8 patches and still shows a small edit in a large file', () => {
  const common = ('a'.repeat(99) + '\n').repeat(12_000);
  const edit = createReviewDiffFile(
    'data.csv',
    Buffer.from(common + 'old\n'),
    base64(common + 'new\n'),
  );
  expect(edit.patch).toContain('-old\n+new');
  // Both files fit on their own, but the replacement includes both lines.
  const large = createReviewDiffFile(
    'text.txt',
    Buffer.from('é'.repeat(135_000)),
    base64('ø'.repeat(135_000)),
  );
  expect(large).toMatchObject({
    patch: null,
    omitted: 'large',
    change: 'modified',
    bytes: 270_000,
    additions: 0,
    deletions: 0,
  });
});

it('keeps smaller patches in snapshot order when the review runs out of space', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-review-'));
  try {
    const git = (...args: string[]) => execa('git', args, { cwd: directory });
    await git('init', '--initial-branch=main');
    const common = ('a'.repeat(99) + '\n').repeat(12_000);
    await writeFile(path.join(directory, 'data.csv'), common + 'old\n');
    for (const name of ['a', 'b', 'c']) {
      await writeFile(path.join(directory, name), '0'.repeat(174_500));
      await writeFile(path.join(directory, name + '.pdf'), Buffer.alloc(8 * 1024 * 1024));
    }
    await writeFile(path.join(directory, 'removed'), 'gone\n');
    await git('add', '--all');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Base');
    const { stdout: baseCommit } = await git('rev-parse', 'HEAD');
    // The three same-size rewrites nearly fill the display budget between them.
    const contents = base64('1'.repeat(174_500));
    const files = await createReviewDiff(
      { path: directory, repository: null, branch: 'main' },
      {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'main',
        baseCommit,
        additions: [
          { path: 'a', contents },
          { path: 'b', contents },
          { path: 'c', contents },
          { path: 'small', contents: base64('keep me'.repeat(300)) },
          { path: 'data.csv', contents: base64(common + 'new\n') },
        ],
        deletions: ['a.pdf', 'b.pdf', 'c.pdf', 'removed'].map((path) => ({ path })),
      },
    );
    expect(files.map((file) => file.path)).toEqual([
      'a',
      'b',
      'c',
      'small',
      'data.csv',
      'a.pdf',
      'b.pdf',
      'c.pdf',
      'removed',
    ]);
    expect(files[0].patch).toContain('+111');
    expect(files[1].patch).toContain('+111');
    expect(files[2]).toMatchObject({ patch: null, omitted: 'limit' });
    expect(files[3].patch).toContain('+keep me');
    expect(files[4].patch).toContain('-old\n+new');
    expect(files[5]).toMatchObject({ patch: null, change: 'deleted', bytes: 8 * 1024 * 1024 });
    expect(files[8].patch).toContain('-gone');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
