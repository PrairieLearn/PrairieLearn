import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReviewConflicts } from './review-conflicts.js';
import {
  MAX_REVIEW_DISPLAYED_DELETION_BYTES,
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

  /** Commit files with Git plumbing, which is much faster than writing thousands of files. */
  async function commit(
    files: Record<string, { contents: string; mode?: string }>,
    parent?: string,
  ) {
    const lines: string[] = [];
    const shas = new Map<string, string>();
    for (const [file, { contents, mode = '100644' }] of Object.entries(files)) {
      if (!shas.has(contents)) {
        shas.set(contents, await git(['hash-object', '-w', '--stdin'], contents));
      }
      lines.push(`${mode} ${shas.get(contents)}\t${file}\0`);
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

  it('reads more paths than fit in arguments, and shows large deletions without contents', async () => {
    // About 2.4 MB of paths, more than Linux and macOS allow in a command's arguments.
    const deep = Array.from({ length: 4 }, (_, index) => `${index}`.repeat(200)).join('/');
    const vendored = Object.fromEntries(
      Array.from({ length: 3000 }, (_, index) => [`${deep}/${index}.js`, { contents: '' }]),
    );
    const large = 'x'.repeat(MAX_REVIEW_DISPLAYED_DELETION_BYTES + 1);
    const baseCommit = await commit({
      ...vendored,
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
      deletions: [...Object.keys(vendored), 'large.js'].map((file) => ({ path: file })),
    };
    const files = await createReviewDiff(course, snapshot);
    expect(files).toHaveLength(3002);
    expect(files[0]).toMatchObject({ path: 'run.sh', change: 'modified', hidden: false });
    expect(files[0].patch).toContain('-echo old\n+echo new');
    // The deletions total more than the display budget, so none of their contents are read.
    expect(files.at(-1)).toMatchObject({
      path: 'large.js',
      change: 'deleted',
      bytes: large.length,
      patch: null,
      hidden: true,
    });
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
});
