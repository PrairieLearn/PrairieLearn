import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

/** Unbundle a captured review into an isolated bare repo and inspect its changed files and contents. */
async function inspectBundle(
  course: string,
  snapshot: ReviewSnapshot,
  bundleBytes: Uint8Array,
): Promise<{
  additions: { path: string; mode: string; contents: Buffer }[];
  deletions: { path: string }[];
}> {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'pl-inspect-bundle-'));
  try {
    const repo = path.join(scratch, 'repo.git');
    const bundlePath = path.join(scratch, 'review.bundle');
    await execa('git', ['init', '--bare', repo]);
    if (snapshot.type === 'github') {
      await writeFile(
        path.join(repo, 'objects/info/alternates'),
        `${path.join(course, '.git/objects')}\n`,
      );
    }
    await writeFile(bundlePath, bundleBytes);
    await execa('git', ['-C', repo, 'bundle', 'unbundle', bundlePath]);
    const { stdout } = await execa(
      'git',
      ['-C', repo, 'diff-tree', '-r', '--no-renames', '-z', snapshot.baseCommit, snapshot.commit],
      { encoding: 'buffer', stripFinalNewline: false },
    );
    const parts = Buffer.from(stdout).toString('utf8').split('\0');
    const additions: { path: string; mode: string; contents: Buffer }[] = [];
    const deletions: { path: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i];
      const filePath = parts[i + 1];
      if (!meta.startsWith(':')) continue;
      const [, newMode, , newSha, status] = meta.slice(1).split(' ');
      if (status === 'D') {
        deletions.push({ path: filePath });
      } else {
        const { stdout: blob } = await execa('git', ['-C', repo, 'cat-file', 'blob', newSha], {
          encoding: 'buffer',
          stripFinalNewline: false,
        });
        additions.push({ path: filePath, mode: newMode, contents: Buffer.from(blob) });
      }
    }
    return { additions, deletions };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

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
  async function capture(source: Parameters<CourseSandbox['captureReview']>[0]) {
    const key = `reviews/test/${++seq}.bundle`;
    const result = await sandbox.captureReview(source, key);
    if (result.status !== 'saved') return result;
    const raw = bucket.get(key);
    if (!raw) throw new Error(`Expected bundle at ${key}`);
    const snapshot = ReviewSnapshotSchema.parse(result.snapshot);
    const files = await inspectBundle(course, snapshot, raw);
    return { status: 'saved' as const, key, snapshot, ...files };
  }
  return { sandbox, capture };
}

const commitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit'];

it('uses the saved local contents as the base for the next review', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-local-review-'));
  // Local sandboxes reach the course through a link into a subdirectory of the repository.
  const course = path.join(directory, 'course');
  const git = async (...args: string[]) => (await execa('git', args, { cwd: directory })).stdout;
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
    expect(first.snapshot.type).toBe('local');
    expect(first.additions).toEqual(
      expect.arrayContaining([
        { path: 'question.html', mode: '100644', contents: Buffer.from('B') },
        { path: 'old', mode: '100644', contents: Buffer.from('new') },
      ]),
    );
    expect(first.deletions).toEqual([{ path: 'old/a.html' }]);
    // A write after capture must still be proposed: only the approved bytes were saved.
    await writeFile(path.join(course, 'question.html'), 'C');
    await sandbox.advanceLocalBaseline(first.key, first.snapshot.baseCommit, first.snapshot.commit);
    expect(await git('ls-tree', '-r', '--name-only', 'refs/prairielearn/saved')).toBe(
      'course/old\ncourse/question.html',
    );
    expect(await git('show', 'refs/prairielearn/saved:course/question.html')).toBe('B');
    const second = await capture(source);
    expect(second).toMatchObject({
      status: 'saved',
      additions: [{ path: 'question.html', mode: '100644', contents: Buffer.from('C') }],
      deletions: [],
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
      },
      additions: [{ path: 'question.html', mode: '100644', contents: Buffer.from('B') }],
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
    const { capture } = createSandbox(course);
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      snapshot: { baseCommit: base },
      additions: [{ path: 'question.html', mode: '100644', contents: Buffer.from('B') }],
      deletions: [],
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
    expect(captured.additions).toEqual(
      expect.arrayContaining([
        { path: 'image.png', mode: '100644', contents: image },
        { path: 'new.html', mode: '100644', contents: Buffer.alloc(0) },
        { path: 'script.sh', mode: '100755', contents: Buffer.from('echo changed') },
        { path: 'replaced/a.html', mode: '100644', contents: Buffer.from('a') },
      ]),
    );
    expect(captured.additions).toHaveLength(4);
    expect(captured.deletions).toEqual(
      expect.arrayContaining([{ path: 'run.sh' }, { path: 'replaced' }]),
    );
    expect(captured.deletions).toHaveLength(2);

    // PL needs a modified file's original to show its diff, but not a deleted file's.
    await writeFile(path.join(course, 'large.bin'), 'small');
    expect(await capture(source)).toEqual({
      status: 'unsupported',
      message: 'Review file is too large: large.bin',
    });
    await rm(path.join(course, 'large.bin'));
    expect(await capture(source)).toMatchObject({
      status: 'saved',
      deletions: expect.arrayContaining([{ path: 'large.bin' }]),
    });
  } finally {
    await rm(course, { recursive: true, force: true });
  }
});
