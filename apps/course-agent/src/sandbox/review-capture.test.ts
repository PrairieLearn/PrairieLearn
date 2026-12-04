import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { expect, it, vi } from 'vitest';

import { MAX_REVIEW_FILE_BYTES } from '@prairielearn/course-agent-types';

import { CourseSandbox } from './sandbox.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
  WorkerEntrypoint: vi.fn(),
  env: {},
}));
vi.mock('@cloudflare/sandbox', () => ({
  DirectoryBackup: vi.fn(),
  Files: class {
    constructor(private container: { course: string }) {}
    async readFile(file: string) {
      return new Response(await readFile(path.resolve(this.container.course, file)));
    }

    async writeFile(file: string, contents: Buffer) {
      await writeFile(file, contents);
    }
  },
}));

function createSandbox(course: string) {
  const container = {
    course,
    running: false,
    exec: async (args: string[]) => ({
      output: async () => {
        const result = await execa(
          args[0],
          args.slice(1).map((arg) => arg.replace('/workspace/session/course', course)),
          {
            encoding: 'buffer',
            reject: false,
            stripFinalNewline: false,
            // The sandbox image configures this identity system-wide.
            env: {
              GIT_AUTHOR_NAME: 'PrairieLearn',
              GIT_AUTHOR_EMAIL: 'course-agent@prairielearn.com',
              GIT_COMMITTER_NAME: 'PrairieLearn',
              GIT_COMMITTER_EMAIL: 'course-agent@prairielearn.com',
            },
          },
        );
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
      },
    }),
  };
  return new CourseSandbox(
    {
      container,
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    } as unknown as DurableObjectState,
    {} as Env,
  );
}

const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit'];

it('uses the saved local contents as the base for the next review', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-local-review-'));
  // Local sandboxes reach the course through a link into a subdirectory of the repository.
  const course = path.join(directory, 'course');
  const git = async (...args: string[]) => (await execa('git', args, { cwd: directory })).stdout;
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  try {
    await git('init', '--initial-branch=local');
    await mkdir(course);
    await writeFile(path.join(course, 'question.html'), 'A');
    await writeFile(path.join(course, 'old.html'), 'old');
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Source');
    await git('update-ref', 'refs/prairielearn/saved', 'HEAD');
    const head = await git('rev-parse', 'HEAD');
    await writeFile(path.join(course, 'question.html'), 'B');
    await rm(path.join(course, 'old.html'));
    const sandbox = createSandbox(course);
    const source = { type: 'local' as const, archiveKey: 'source', directory: 'course' };
    const snapshot = await sandbox.captureReview(source);
    if ('unsupported' in snapshot) throw new Error(snapshot.unsupported);
    expect(snapshot).toEqual({
      type: 'local',
      additions: [{ path: 'question.html', contents: base64('B') }],
      deletions: [{ path: 'old.html' }],
    });
    // A write after capture must still be proposed: only the approved bytes were saved.
    await writeFile(path.join(course, 'question.html'), 'C');
    await sandbox.advanceLocalBaseline([
      ...snapshot.additions,
      ...snapshot.deletions.map(({ path }) => ({ path, contents: null })),
    ]);
    expect(await git('ls-tree', '-r', '--name-only', 'refs/prairielearn/saved')).toBe(
      'course/question.html',
    );
    expect(await git('show', 'refs/prairielearn/saved:course/question.html')).toBe('B');
    expect(await sandbox.captureReview(source)).toEqual({
      type: 'local',
      additions: [{ path: 'question.html', contents: base64('C') }],
      deletions: [],
    });
    // The agent's checkout is untouched: its commit and unstaged edits remain.
    expect(await git('rev-parse', 'HEAD')).toBe(head);
    expect(await git('status', '--porcelain')).toBe(' D course/old.html\n M course/question.html');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('diffs a GitHub checkout against its base when the agent fetched without merging', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-github-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  try {
    await git('init', '--initial-branch=main');
    await writeFile(path.join(course, 'question.html'), 'A');
    await writeFile(path.join(course, 'other.html'), 'old');
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Base');
    const base = await git('rev-parse', 'HEAD');
    // A fetch moves the remote-tracking ref to a newer upstream commit the checkout lacks.
    await writeFile(path.join(course, 'other.html'), 'new');
    await git(...commitArgs, '--all', '-m', 'Upstream');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git('reset', '--hard', base);
    await writeFile(path.join(course, 'question.html'), 'B');
    const snapshot = await createSandbox(course).captureReview({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'main',
    });
    // Diffing against the fetched tip would also propose reverting other.html to "old".
    expect(snapshot).toEqual({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'main',
      baseCommit: base,
      additions: [{ path: 'question.html', contents: Buffer.from('B').toString('base64') }],
      deletions: [],
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});

it('finds the base in a shallow clone after a fetch, and explains when history was rewritten', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-shallow-review-'));
  const upstream = path.join(directory, 'upstream');
  const course = path.join(directory, 'course');
  const inUpstream = async (...args: string[]) =>
    (await execa('git', args, { cwd: upstream })).stdout;
  const inCourse = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  const source = { type: 'github' as const, repository: 'PrairieLearn/course', branch: 'main' };
  try {
    await mkdir(upstream);
    await inUpstream('init', '--initial-branch=main');
    await writeFile(path.join(upstream, 'question.html'), 'A');
    await inUpstream('add', '--all');
    await inUpstream(...commitArgs, '-m', 'First');
    await writeFile(path.join(upstream, 'other.html'), 'old');
    await inUpstream('add', '--all');
    await inUpstream(...commitArgs, '-m', 'Second');
    await execa('git', ['clone', '--depth', '1', `file://${upstream}`, course]);
    const base = await inCourse('rev-parse', 'HEAD');
    await writeFile(path.join(course, 'question.html'), 'B');
    // A normal fetch in a shallow clone still connects the new commits to the cloned tip.
    await writeFile(path.join(upstream, 'other.html'), 'new');
    await inUpstream(...commitArgs, '--all', '-m', 'Upstream');
    await inCourse('fetch', 'origin');
    const sandbox = createSandbox(course);
    expect(await sandbox.captureReview(source)).toMatchObject({
      baseCommit: base,
      additions: [{ path: 'question.html', contents: Buffer.from('B').toString('base64') }],
      deletions: [],
    });
    // Rewriting the branch leaves no common ancestor with the checkout.
    await inUpstream('checkout', '--orphan', 'rewritten');
    await inUpstream(...commitArgs, '--all', '-m', 'Rewritten');
    await inUpstream('branch', '-M', 'rewritten', 'main');
    await inCourse('fetch', '--force', 'origin', 'main:refs/remotes/origin/main');
    const unsupported = await sandbox.captureReview(source);
    expect(unsupported).toEqual({ unsupported: expect.stringContaining('git fetch --unshallow') });
    // Other merge-base failures, such as a missing remote ref, are faults to report, not advice.
    await expect(sandbox.captureReview({ ...source, branch: 'missing' })).rejects.toThrow(
      'Sandbox command failed',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('captures every change in one bundle and explains changes reviews cannot apply', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-batch-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  const source = { type: 'github' as const, repository: 'PrairieLearn/course', branch: 'main' };
  try {
    await git('init', '--initial-branch=main');
    await mkdir(path.join(course, 'questions'));
    await writeFile(path.join(course, 'questions/a.html'), 'a');
    await writeFile(path.join(course, 'questions/b.html'), 'b');
    await writeFile(path.join(course, 'same.html'), 'same');
    await writeFile(path.join(course, 'script.sh'), 'echo');
    await chmod(path.join(course, 'script.sh'), 0o755);
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const sandbox = createSandbox(course);

    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    await writeFile(path.join(course, 'questions/a.html'), 'changed');
    await rm(path.join(course, 'questions/b.html'));
    // Rewriting identical contents is not a change.
    await writeFile(path.join(course, 'same.html'), 'same');
    await writeFile(path.join(course, 'image.png'), image);
    await writeFile(path.join(course, 'questions/new.html'), '');
    const snapshot = await sandbox.captureReview(source);
    if ('unsupported' in snapshot) throw new Error(snapshot.unsupported);
    expect(snapshot.additions).toEqual(
      expect.arrayContaining([
        { path: 'questions/a.html', contents: Buffer.from('changed').toString('base64') },
        { path: 'image.png', contents: image.toString('base64') },
        { path: 'questions/new.html', contents: '' },
      ]),
    );
    expect(snapshot.additions).toHaveLength(3);
    expect(snapshot.deletions).toEqual([{ path: 'questions/b.html' }]);

    // A directory replaced by a file deletes the files that were inside it.
    await rm(path.join(course, 'questions'), { recursive: true });
    await writeFile(path.join(course, 'questions'), 'now a file');
    const replaced = await sandbox.captureReview(source);
    if ('unsupported' in replaced) throw new Error(replaced.unsupported);
    expect(replaced.deletions).toEqual(
      expect.arrayContaining([{ path: 'questions/a.html' }, { path: 'questions/b.html' }]),
    );
    await rm(path.join(course, 'questions'));
    await git('checkout', '--', 'questions');

    // Executable files keep their mode in PL, so they can be edited and deleted.
    await writeFile(path.join(course, 'script.sh'), 'echo changed');
    await writeFile(path.join(course, 'run.sh'), 'echo');
    await chmod(path.join(course, 'run.sh'), 0o755);
    const executable = await sandbox.captureReview(source);
    if ('unsupported' in executable) throw new Error(executable.unsupported);
    expect(executable.additions.map((file) => file.path)).toEqual(
      expect.arrayContaining(['script.sh', 'run.sh']),
    );
    await rm(path.join(course, 'script.sh'));
    await rm(path.join(course, 'run.sh'));
    const deleted = await sandbox.captureReview(source);
    if ('unsupported' in deleted) throw new Error(deleted.unsupported);
    expect(deleted.deletions).toEqual(expect.arrayContaining([{ path: 'script.sh' }]));
    await git('checkout', '--', 'script.sh');

    // PL needs a modified file's original to show its diff, but not a deleted file's.
    await writeFile(path.join(course, 'large.bin'), Buffer.alloc(MAX_REVIEW_FILE_BYTES + 1));
    await git('add', 'large.bin');
    await git(...commitArgs, '-m', 'Large');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // Modes aren't reviewed, so a large file whose mode changed is unchanged.
    await chmod(path.join(course, 'large.bin'), 0o755);
    const unchanged = await sandbox.captureReview(source);
    if ('unsupported' in unchanged) throw new Error(unchanged.unsupported);
    expect(unchanged.additions.map((file) => file.path)).not.toContain('large.bin');
    await writeFile(path.join(course, 'large.bin'), 'small');
    expect(await sandbox.captureReview(source)).toEqual({
      unsupported: 'Review file is too large: large.bin',
    });
    await rm(path.join(course, 'large.bin'));
    expect(await sandbox.captureReview(source)).toMatchObject({
      deletions: [{ path: 'large.bin' }],
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});
