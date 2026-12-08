import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServerJob } from '../../../lib/server-jobs.js';

import { checkReviewConflicts } from './review-conflicts.js';
import {
  MAX_REVIEW_DISPLAYED_DELETION_BYTES,
  MAX_REVIEW_DISPLAYED_DELETION_FILES,
  createReviewDiff,
} from './review-diff.js';

vi.mock('@prairielearn/named-locks', () => ({
  doWithLock: async <T>(_name: string, _options: unknown, fn: () => Promise<T>) => fn(),
}));

describe('Git bundle reviews', () => {
  let directory: string;
  let bundleDir: string;
  let bundleCounter = 0;

  const git = async (args: string[], input?: string | Buffer) =>
    (await execa('git', args, { cwd: directory, input })).stdout;

  /** Commit files with Git plumbing, which can also commit a symlink or binary buffer. */
  async function commit(
    files: Record<string, { contents: string | Buffer; mode?: string }>,
    parent?: string,
  ) {
    const lines: string[] = [];
    for (const [file, { contents, mode = '100644' }] of Object.entries(files)) {
      const sha = await git(['hash-object', '-w', '--stdin'], contents);
      lines.push(`${mode} ${sha.trim()}\t${file}\0`);
    }
    await execa('git', ['read-tree', '--empty'], { cwd: directory });
    if (lines.length > 0) {
      await git(['update-index', '-z', '--index-info'], lines.join(''));
    }
    const tree = (await git(['write-tree'])).trim();
    return (
      await git(['commit-tree', tree, '-m', 'Commit', ...(parent ? ['-p', parent] : [])])
    ).trim();
  }

  /** Pack an incremental GitHub bundle from `baseCommit` to a proposed commit. */
  async function createGithubBundle(
    baseCommit: string,
    proposedFiles: Record<string, { contents: string | Buffer; mode?: string }>,
  ) {
    const proposedCommit = await commit(proposedFiles, baseCommit);
    const ref = `refs/heads/review-${++bundleCounter}`;
    const bundlePath = path.join(bundleDir, `github-${bundleCounter}.bundle`);
    await git(['update-ref', ref, proposedCommit]);
    await git(['bundle', 'create', bundlePath, `^${baseCommit}`, ref]);
    await git(['update-ref', '-d', ref]);
    return {
      bundlePath,
      snapshot: {
        type: 'github' as const,
        repository: 'PrairieLearn/course',
        branch: 'main',
        baseCommit,
        commit: proposedCommit,
      },
    };
  }

  /** Pack a self-contained two-commit orphan local bundle (empty placeholders -> proposed files). */
  async function createLocalBundle(
    additions: Record<string, string | Buffer>,
    deletions: string[],
  ) {
    const scratch = await mkdtemp(path.join(bundleDir, 'local-src-'));
    const g = async (args: string[], input?: string | Buffer) =>
      (await execa('git', args, { cwd: scratch, input })).stdout.trim();
    await g(['init', '--bare']);
    const writeTree = async (entries: Record<string, string | Buffer>) => {
      await execa('git', ['-C', scratch, 'read-tree', '--empty']);
      const lines: string[] = [];
      for (const [file, contents] of Object.entries(entries)) {
        const sha = await g(['hash-object', '-w', '--stdin'], contents);
        lines.push(`100644 ${sha}\t${file}\0`);
      }
      if (lines.length > 0) {
        await g(['update-index', '-z', '--index-info'], lines.join(''));
      }
      return await g(['write-tree']);
    };
    const baseTree = await writeTree(Object.fromEntries(deletions.map((file) => [file, ''])));
    const baseCommit = await g(['commit-tree', baseTree, '-m', 'base']);
    const proposedTree = await writeTree(additions);
    const proposedCommit = await g(['commit-tree', proposedTree, '-p', baseCommit, '-m', 'prop']);
    const bundlePath = path.join(bundleDir, `local-${++bundleCounter}.bundle`);
    await g(['update-ref', 'refs/heads/review', proposedCommit]);
    await g(['bundle', 'create', bundlePath, 'refs/heads/review']);
    return {
      bundlePath,
      snapshot: { type: 'local' as const, baseCommit, commit: proposedCommit },
    };
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'pl-review-diff-'));
    bundleDir = await mkdtemp(path.join(os.tmpdir(), 'pl-review-bundles-'));
    await git(['init', '--initial-branch=main']);
    await git(['config', 'user.name', 'Test']);
    await git(['config', 'user.email', 'test@example.com']);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(bundleDir, { recursive: true, force: true });
  });

  it('diffs added, modified, deleted, binary, and local files with accurate line counts', async () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const baseCommit = await commit({
      'b.txt': { contents: 'keep\nold\ngone\n' },
      'c.txt': { contents: 'gone!\n' },
      'bin-to-text.txt': { contents: image },
    });
    const { snapshot, bundlePath } = await createGithubBundle(baseCommit, {
      'a.txt': { contents: '++ one\n-- two\n' },
      'a.png': { contents: image },
      'b.txt': { contents: 'keep\nnew\n' },
      'bin-to-text.txt': { contents: 'text\n' },
    });
    const course = { path: directory, repository: null, branch: 'main' };
    const files = await createReviewDiff(course, snapshot, bundlePath);
    const byPath = new Map(files.map((file) => [file.path, file]));

    expect(byPath.get('a.txt')).toMatchObject({
      change: 'added',
      bytes: 14,
      additions: 2,
      deletions: 0,
      hidden: false,
    });
    expect(byPath.get('a.txt')!.patch).toContain('+-- two');
    expect(byPath.get('b.txt')).toMatchObject({
      change: 'modified',
      additions: 1,
      deletions: 2,
    });
    expect(byPath.get('c.txt')).toMatchObject({
      change: 'deleted',
      bytes: 6,
      additions: 0,
      deletions: 1,
    });
    expect(byPath.get('a.png')).toEqual({
      path: 'a.png',
      change: 'added',
      bytes: 6,
      patch: null,
      hidden: false,
      additions: 0,
      deletions: 0,
    });
    expect(byPath.get('bin-to-text.txt')).toMatchObject({
      change: 'modified',
      patch: null,
    });

    // Local mode diffs a self-contained orphan bundle against files on disk.
    const localCourseDir = await mkdtemp(path.join(bundleDir, 'local-course-'));
    await writeFile(path.join(localCourseDir, 'mod.txt'), 'old\n');
    await writeFile(path.join(localCourseDir, 'gone.txt'), 'bye\n');
    const local = await createLocalBundle({ 'mod.txt': 'new\n', 'added.txt': 'hi\n' }, [
      'gone.txt',
    ]);
    const localFiles = await createReviewDiff(
      { path: localCourseDir, repository: null, branch: 'main' },
      local.snapshot,
      local.bundlePath,
    );
    const localByPath = new Map(localFiles.map((file) => [file.path, file]));
    expect(localByPath.get('mod.txt')).toMatchObject({
      change: 'modified',
      additions: 1,
      deletions: 1,
    });
    expect(localByPath.get('added.txt')).toMatchObject({
      change: 'added',
      additions: 1,
      deletions: 0,
    });
    expect(localByPath.get('gone.txt')).toMatchObject({
      change: 'deleted',
      additions: 0,
      deletions: 1,
    });
  });

  it('diffs executable files, and shows large deletions without contents', async () => {
    const large = 'x'.repeat(MAX_REVIEW_DISPLAYED_DELETION_BYTES + 1);
    const baseCommit = await commit({
      'large.js': { contents: large },
      'run.sh': { contents: 'echo old\n', mode: '100755' },
    });
    const { snapshot, bundlePath } = await createGithubBundle(baseCommit, {
      'run.sh': { contents: 'echo new\n', mode: '100755' },
    });
    const course = { path: directory, repository: null, branch: 'main' };
    const files = await createReviewDiff(course, snapshot, bundlePath);
    const byPath = new Map(files.map((file) => [file.path, file]));
    expect(files).toHaveLength(2);
    expect(byPath.get('run.sh')).toMatchObject({ change: 'modified', hidden: false });
    expect(byPath.get('run.sh')!.patch).toContain('-echo old\n+echo new');
    expect(byPath.get('large.js')).toMatchObject({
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
    const { snapshot, bundlePath } = await createGithubBundle(baseCommit, {});
    const course = { path: directory, repository: null, branch: 'main' };
    const files = await createReviewDiff(course, snapshot, bundlePath);
    expect(files).toHaveLength(deletedCount);
    expect(files.every((file) => file.hidden && file.patch === null && file.bytes === 1)).toBe(
      true,
    );
  });

  it('refuses to write through a file that became a symlink with the same blob ID', async () => {
    const baseCommit = await commit({ 'a.txt': { contents: 'target' } });
    const head = await commit({ 'a.txt': { contents: 'target', mode: '120000' } }, baseCommit);
    const { snapshot, bundlePath } = await createGithubBundle(baseCommit, {
      'a.txt': { contents: 'new' },
    });
    await git(['reset', '--hard', head]);
    const course = { path: directory, repository: null, branch: 'main' };
    const job = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(checkReviewConflicts(course, snapshot, bundlePath, job)).rejects.toThrow(
      "Course files became symlinks or submodules since this proposal, and reviews can't write to them: a.txt.",
    );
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
    const course = { path: directory, repository: null, branch: 'main' };

    const replaceDir = await createGithubBundle(baseCommit, {
      dir: { contents: 'now a file' },
    });
    const symlinkAnc = await createGithubBundle(baseCommit, {
      'dir/a.txt': { contents: 'a' },
      'link/new.txt': { contents: 'evil' },
    });
    const fileAnc = await createGithubBundle(baseCommit, {
      'dir/a.txt': { contents: 'a' },
      'existing/child.txt': { contents: 'child' },
    });
    await git(['reset', '--hard', head]);

    // Replacing dir/ with a file must conflict on newly committed dir/b.txt instead of wiping it.
    const replaceDirJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(course, replaceDir.snapshot, replaceDir.bundlePath, replaceDirJob),
    ).rejects.toThrow('Course files changed since this proposal: dir/b.txt.');
    expect(replaceDirJob.data.courseAgentConflict).toEqual({ paths: ['dir/b.txt'] });

    // Writing inside a path whose ancestor became a symlink must be refused.
    const symlinkAncestorJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(course, symlinkAnc.snapshot, symlinkAnc.bundlePath, symlinkAncestorJob),
    ).rejects.toThrow(
      "Course files became symlinks or submodules since this proposal, and reviews can't write to them: link.",
    );

    // Writing inside a path that became a regular file upstream must conflict on that file.
    const fileAncestorJob = { data: {} as Record<string, unknown> } as ServerJob;
    await expect(
      checkReviewConflicts(course, fileAnc.snapshot, fileAnc.bundlePath, fileAncestorJob),
    ).rejects.toThrow('Course files changed since this proposal: existing.');
  });
});
