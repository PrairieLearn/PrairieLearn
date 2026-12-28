import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
    constructor(private container: { course: string }) {}
    async readFile(file: string) {
      return new Response(await readFile(path.resolve(this.container.course, file)));
    }

    async writeFile(file: string, contents: Buffer | ReadableStream<Uint8Array>) {
      const data =
        contents instanceof Uint8Array
          ? contents
          : new Uint8Array(await new Response(contents).arrayBuffer());
      await writeFile(file, data);
    }
  },
}));

// Node has no stream that fails unless it carries exactly the promised number of bytes.
vi.stubGlobal(
  'FixedLengthStream',
  class extends TransformStream<Uint8Array, Uint8Array> {
    constructor(remaining: number) {
      super({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          controller.enqueue(chunk);
        },
        flush() {
          if (remaining !== 0) throw new TypeError('Wrong stream length');
        },
      });
    }
  },
);

function createSandbox(course: string) {
  const bucket = new Map<string, Buffer>();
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
      put: async (key: string, value: ReadableStream) => {
        bucket.set(key, Buffer.from(await new Response(value).arrayBuffer()));
      },
      get: async (key: string) => {
        const bytes = bucket.get(key);
        return bytes ? { body: new Response(new Uint8Array(bytes)).body! } : null;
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
  async function capture(source: Parameters<CourseSandbox['captureReview']>[0]): Promise<
    | {
        status: 'saved';
        key: string;
        snapshot: ReviewSnapshot;
        contents: Record<string, Buffer>;
      }
    | { status: 'empty' }
    | { status: 'unsupported'; message: string }
  > {
    const key = `reviews/test/${++seq}`;
    const result = await sandbox.captureReview(source, key);
    if (result.status !== 'saved') return result;
    const raw = bucket.get(key);
    if (!raw) throw new Error(`Expected snapshot at ${key}`);
    let offset = raw.indexOf('\n') + 1;
    const snapshot = ReviewSnapshotSchema.parse(JSON.parse(raw.toString('utf8', 0, offset)));
    const contents: Record<string, Buffer> = {};
    for (const file of snapshot.additions) {
      contents[file.path] = raw.subarray(offset, offset + file.size);
      offset += file.size;
    }
    expect(offset).toBe(raw.length);
    return { status: 'saved', key, snapshot, contents };
  }
  return { sandbox, capture };
}

const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit'];

it('uses the saved local contents as the base for the next review', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-local-review-'));
  // Local sandboxes for subdirectory courses reach the course through a link into the repository.
  const course = path.join(directory, 'course');
  const git = async (...args: string[]) => (await execa('git', args, { cwd: directory })).stdout;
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
    const { sandbox, capture } = createSandbox(course);
    const source = { type: 'local' as const, archiveKey: 'source', directory: 'course' };
    const first = await capture(source);
    if (first.status !== 'saved') throw new Error(`Unexpected status: ${first.status}`);
    expect(first.snapshot).toEqual({
      type: 'local',
      additions: [{ path: 'question.html', size: 1 }],
      deletions: [{ path: 'old.html' }],
    });
    expect(first.contents).toEqual({ 'question.html': Buffer.from('B') });
    // A write after capture must still be proposed: only the approved bytes were saved.
    await writeFile(path.join(course, 'question.html'), 'C');
    await sandbox.advanceLocalBaseline(first.key);
    expect(await git('ls-tree', '-r', '--name-only', 'refs/prairielearn/saved')).toBe(
      'course/question.html',
    );
    expect(await git('show', 'refs/prairielearn/saved:course/question.html')).toBe('B');
    const second = await capture(source);
    expect(second).toMatchObject({
      status: 'saved',
      snapshot: { deletions: [] },
      contents: { 'question.html': Buffer.from('C') },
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
        additions: [{ path: 'question.html', size: 1 }],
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
        additions: [{ path: 'question.html', size: 1 }],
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

it('captures binary, empty, executable, and replaced files, skips submodules and mode-only commits, and rejects large files and nested repositories', async () => {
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
    // An untouched submodule doesn't affect a review.
    await mkdir(path.join(course, 'vendor/sub'), { recursive: true });
    await git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`);
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { capture } = createSandbox(course);

    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    // Rewriting identical contents is not a change, and modes aren't reviewed even if committed.
    await writeFile(path.join(course, 'same.html'), 'same');
    await chmod(path.join(course, 'same.html'), 0o755);
    await git('add', 'same.html');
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
    expect(captured.contents).toEqual({
      'image.png': image,
      'new.html': Buffer.alloc(0),
      'script.sh': Buffer.from('echo changed'),
      'replaced/a.html': Buffer.from('a'),
    });
    expect(captured.snapshot.deletions).toEqual(
      expect.arrayContaining([{ path: 'run.sh' }, { path: 'replaced' }]),
    );
    expect(captured.snapshot.deletions).toHaveLength(2);

    // Only a file's new contents need to fit the limit, not the file it replaces or deletes.
    await writeFile(path.join(course, 'large.bin'), Buffer.alloc(MAX_REVIEW_FILE_BYTES + 2));
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('large.bin is larger than 50 MiB'),
    });
    await writeFile(path.join(course, 'large.bin'), 'small');
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      contents: { 'large.bin': Buffer.from('small') },
    });
    await rm(path.join(course, 'large.bin'));
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: {
        deletions: expect.arrayContaining([{ path: 'large.bin' }]),
      },
    });

    await mkdir(path.join(course, 'replaced'), { recursive: true });
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Folder');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await rm(path.join(course, 'replaced'), { recursive: true });
    await writeFile(path.join(course, 'replaced'), 'file again');
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('replaced replaces a folder'),
    });
    await rm(path.join(course, 'replaced'));

    // Git lists a nested repository without its files, so accepting it would leave them out.
    await git('init', 'widget');
    await writeFile(path.join(course, 'widget/widget.js'), 'widget');
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('widget/ contains its own Git repository'),
    });
    // Once staged, it stays listed without its files even after its .git directory is removed.
    await git('-C', 'widget', 'add', '--all');
    await git('-C', 'widget', ...commitArgs, '-m', 'Widget');
    await git('add', 'widget');
    await rm(path.join(course, 'widget/.git'), { recursive: true });
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('widget contains its own Git repository'),
    });
    await git('rm', '--cached', '-f', 'widget');
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      contents: { 'widget/widget.js': Buffer.from('widget') },
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});

it('deletes symlinks, and refuses to add, change, or replace one', async () => {
  const course = await mkdtemp(path.join(os.tmpdir(), 'pl-symlink-review-'));
  const git = async (...args: string[]) => (await execa('git', args, { cwd: course })).stdout;
  const link = path.join(course, 'link');
  try {
    await git('init', '--initial-branch=main');
    await mkdir(path.join(course, 'shared'));
    await writeFile(path.join(course, 'shared/a.py'), 'a');
    await symlink('shared', link);
    await git('add', '--all');
    await git(...commitArgs, '-m', 'Base');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { capture } = createSandbox(course);
    const source = { type: 'github' as const, repository: 'PrairieLearn/course', branch: 'main' };

    await rm(link);
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: { additions: [], deletions: [{ path: 'link' }] },
    });
    // A real copy of the directory it pointed to replaces the link.
    await mkdir(link);
    await writeFile(path.join(link, 'a.py'), 'a');
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: { additions: [{ path: 'link/a.py', size: 1 }], deletions: [{ path: 'link' }] },
    });
    await rm(link, { recursive: true });
    await writeFile(link, 'a');
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('link is a symlink in the course'),
    });
    await rm(link);
    await symlink('shared/a.py', link);
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: expect.stringContaining('link is a symlink in the course'),
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});
