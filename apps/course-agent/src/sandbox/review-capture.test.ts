import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { expect, it, vi } from 'vitest';

import {
  MAX_REVIEW_FILE_BYTES,
  type ReviewSnapshot,
  ReviewSnapshotSchema,
} from '@prairielearn/course-agent-types';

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
    async writeFile(file: string, contents: Buffer | ReadableStream<Uint8Array>) {
      const data =
        contents instanceof Uint8Array
          ? contents
          : new Uint8Array(await new Response(contents).arrayBuffer());
      await writeFile(file, data);
    }
  },
}));

function createSandbox(course: string) {
  const bucket = new Map<string, Uint8Array>();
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
  const env = {
    CHECKPOINTS: {
      put: async (key: string, value: Uint8Array) => {
        bucket.set(key, new Uint8Array(value));
      },
      get: async (key: string) => {
        const bytes = bucket.get(key);
        return bytes ? { body: new Response(bytes).body! } : null;
      },
    },
  } as unknown as Env;
  const sandbox = new CourseSandbox(
    {
      container,
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
    } as unknown as DurableObjectState,
    env,
  );
  let seq = 0;
  async function capture(
    source: Parameters<CourseSandbox['captureReview']>[0],
  ): Promise<
    | { status: 'saved'; key: string; snapshot: ReviewSnapshot }
    | { status: 'empty' }
    | { status: 'unsupported'; message: string }
  > {
    const key = `reviews/test/${++seq}.json`;
    const result = await sandbox.captureReview(source, key);
    if (result.status !== 'saved') return result;
    const raw = bucket.get(key);
    if (!raw) throw new Error(`Expected snapshot at ${key}`);
    return {
      status: 'saved',
      key,
      snapshot: ReviewSnapshotSchema.parse(JSON.parse(Buffer.from(raw).toString('utf8'))),
    };
  }
  return { sandbox, capture };
}

const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit'];

it('uses the saved local contents as the base for the next review', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-local-review-'));
  // Local sandboxes for subdirectory courses reach the course through a link into the repository.
  const course = path.join(directory, 'course');
  const git = async (...args: string[]) => (await execa('git', args, { cwd: directory })).stdout;
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  try {
    await git('init', '--initial-branch=local');
    await mkdir(course);
    await writeFile(path.join(course, 'question.html'), 'A');
    await mkdir(path.join(course, 'old'));
    await writeFile(path.join(course, 'old/a.html'), 'old');
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Source');
    await git('update-ref', 'refs/prairielearn/saved', 'HEAD');
    const head = await git('rev-parse', 'HEAD');
    await writeFile(path.join(course, 'question.html'), 'B');
    // A file replaces a directory.
    await rm(path.join(course, 'old'), { recursive: true });
    await writeFile(path.join(course, 'old'), 'new');
    const { sandbox, capture } = createSandbox(course);
    const source = { type: 'local' as const, archiveKey: 'source', directory: 'course' };
    const first = await capture(source);
    if (first.status !== 'saved') throw new Error(`Unexpected status: ${first.status}`);
    expect(first.snapshot).toEqual({
      type: 'local',
      additions: [
        { path: 'question.html', contents: base64('B') },
        { path: 'old', contents: base64('new') },
      ],
      deletions: [{ path: 'old/a.html' }],
    });
    // A write after capture must still be proposed: only the approved bytes were saved.
    await writeFile(path.join(course, 'question.html'), 'C');
    await sandbox.advanceLocalBaseline(first.key);
    expect(await git('ls-tree', '-r', '--name-only', 'refs/prairielearn/saved')).toBe(
      'course/old\ncourse/question.html',
    );
    expect(await git('show', 'refs/prairielearn/saved:course/question.html')).toBe('B');
    const second = await capture(source);
    expect(second).toMatchObject({
      status: 'saved',
      snapshot: {
        type: 'local',
        additions: [{ path: 'question.html', contents: base64('C') }],
        deletions: [],
      },
    });
    // The agent's checkout is untouched: its commit and unstaged edits remain.
    expect(await git('rev-parse', 'HEAD')).toBe(head);
    expect(await git('status', '--porcelain')).toBe(
      ' D course/old/a.html\n M course/question.html\n?? course/old',
    );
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
    const result = await createSandbox(course).capture({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'main',
    });
    // Diffing against the fetched tip would also propose reverting other.html to "old".
    expect(result).toMatchObject({
      status: 'saved',
      snapshot: {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'main',
        baseCommit: base,
        additions: [{ path: 'question.html', contents: Buffer.from('B').toString('base64') }],
        deletions: [],
      },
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
    const { capture } = createSandbox(course);
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: {
        baseCommit: base,
        additions: [{ path: 'question.html', contents: Buffer.from('B').toString('base64') }],
        deletions: [],
      },
    });
    // Rewriting the branch leaves no common ancestor with the checkout.
    await inUpstream('checkout', '--orphan', 'rewritten');
    await inUpstream(...commitArgs, '--all', '-m', 'Rewritten');
    await inUpstream('branch', '-M', 'rewritten', 'main');
    await inCourse('fetch', '--force', 'origin', 'main:refs/remotes/origin/main');
    const unsupported = await capture(source);
    expect(unsupported).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('git fetch --unshallow'),
    });
    // Other merge-base failures, such as a missing remote ref, are faults to report, not advice.
    await expect(capture({ ...source, branch: 'missing' })).rejects.toThrow(
      'Sandbox command failed',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('captures binary, empty, executable, and replaced files, skips submodules and mode-only commits, and rejects large modified originals', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-batch-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  const source = { type: 'github' as const, repository: 'PrairieLearn/course', branch: 'main' };
  try {
    await git('init', '--initial-branch=main');
    await writeFile(path.join(course, 'same.html'), 'same');
    await writeFile(path.join(course, 'script.sh'), 'echo');
    await writeFile(path.join(course, 'run.sh'), 'echo');
    await writeFile(path.join(course, 'replaced'), 'file');
    await writeFile(path.join(course, 'large.bin'), Buffer.alloc(MAX_REVIEW_FILE_BYTES + 1));
    await chmod(path.join(course, 'script.sh'), 0o755);
    await chmod(path.join(course, 'run.sh'), 0o755);
    await git('add', '--all');
    // An untouched submodule in the repo must not break ls-tree size parsing.
    await mkdir(path.join(course, 'vendor/sub'), { recursive: true });
    await git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`);
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { capture } = createSandbox(course);

    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    // Rewriting identical contents is not a change, and modes aren't reviewed even if committed.
    await writeFile(path.join(course, 'same.html'), 'same');
    await chmod(path.join(course, 'large.bin'), 0o755);
    await git('add', 'large.bin');
    await git(...commitArgs, '-m', 'Mode only');
    await writeFile(path.join(course, 'image.png'), image);
    await writeFile(path.join(course, 'new.html'), '');
    // Executable files keep their mode in PL, so they can be edited and deleted.
    await writeFile(path.join(course, 'script.sh'), 'echo changed');
    await rm(path.join(course, 'run.sh'));
    // A directory replaces a file.
    await rm(path.join(course, 'replaced'));
    await mkdir(path.join(course, 'replaced'));
    await writeFile(path.join(course, 'replaced/a.html'), 'a');
    const captured = await capture(source);
    if (captured.status !== 'saved') throw new Error(`Unexpected status: ${captured.status}`);
    expect(captured.snapshot.additions).toEqual(
      expect.arrayContaining([
        { path: 'image.png', contents: image.toString('base64') },
        { path: 'new.html', contents: '' },
        { path: 'script.sh', contents: Buffer.from('echo changed').toString('base64') },
        { path: 'replaced/a.html', contents: Buffer.from('a').toString('base64') },
      ]),
    );
    expect(captured.snapshot.additions).toHaveLength(4);
    expect(captured.snapshot.deletions).toEqual(
      expect.arrayContaining([{ path: 'run.sh' }, { path: 'replaced' }]),
    );
    expect(captured.snapshot.deletions).toHaveLength(2);

    // PL needs a modified file's original to show its diff, but not a deleted file's.
    await writeFile(path.join(course, 'large.bin'), 'small');
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: 'Review file is too large: large.bin',
    });
    await rm(path.join(course, 'large.bin'));
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: {
        deletions: expect.arrayContaining([{ path: 'large.bin' }]),
      },
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});

it('includes ignored files that hold what a changed file held before, but no others', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-ignored-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  const write = (file: string, contents: string) => writeFile(path.join(course, file), contents);
  const move = (from: string, to: string) => rename(path.join(course, from), path.join(course, to));
  try {
    await git('init', '--initial-branch=main');
    await write('.gitignore', 'data/\n*.pdf\n');
    await mkdir(path.join(course, 'old/data'), { recursive: true });
    await write('old/data/grades.csv', 'a,b');
    await write('old/__init__.py', '');
    await write('syllabus.pdf', '2025');
    await write('handout.pdf', 'first draft');
    await write('handout-v2.pdf', 'second draft');
    await git('add', '--all', '--force');
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    await move('old', 'new');
    // The original's path is in use again.
    await move('syllabus.pdf', 'syllabus-2025.pdf');
    await write('syllabus.pdf', '2026');
    // Git lists this path twice: as removed from its index and as a new ignored file.
    await git('rm', 'handout.pdf');
    await move('handout-v2.pdf', 'handout.pdf');
    // Files the agent made while working. One is as long as an original.
    await write('notes.pdf', '2027');
    await write('empty.pdf', '');

    const captured = await createSandbox(course).capture({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'main',
    });
    if (captured.status !== 'saved') throw new Error(`Unexpected status: ${captured.status}`);
    expect(captured.snapshot.additions.map((file) => file.path).toSorted()).toEqual([
      'handout.pdf',
      'new/__init__.py',
      'new/data/grades.csv',
      'syllabus-2025.pdf',
      'syllabus.pdf',
    ]);
    expect(captured.snapshot.deletions.map((file) => file.path).toSorted()).toEqual([
      'handout-v2.pdf',
      'old/__init__.py',
      'old/data/grades.csv',
    ]);
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});

it('refuses a nested Git repository instead of leaving out its files', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-nested-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  try {
    await git('init', '--initial-branch=main');
    await writeFile(path.join(course, 'question.html'), 'A');
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await writeFile(path.join(course, 'question.html'), 'B');
    await git('init', 'widget');
    await writeFile(path.join(course, 'widget/widget.js'), 'widget');
    expect(
      await createSandbox(course).capture({
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'main',
      }),
    ).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('widget/ contains its own Git repository'),
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});
