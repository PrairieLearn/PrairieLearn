import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { expect, it, onTestFinished, vi } from 'vitest';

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
        { path: 'question.html', size: 1 },
        { path: 'old', size: 3 },
      ],
      deletions: [{ path: 'old/a.html' }],
    });
    expect(first.contents).toEqual({ 'question.html': Buffer.from('B'), old: Buffer.from('new') });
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
      snapshot: { deletions: [] },
      contents: { 'question.html': Buffer.from('C') },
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

interface CourseFiles {
  path: (file: string) => string;
  git: (...args: string[]) => Promise<string>;
  write: (file: string, contents: string | Buffer) => Promise<void>;
  remove: (file: string) => Promise<void>;
}

/** A course on GitHub, where `setUp` makes its latest commit. `review` captures what changed since. */
async function githubCourse(setUp: (course: CourseFiles) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pl-course-review-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const course = {
    path: (file: string) => path.join(directory, file),
    git: async (...args: string[]) => (await execa('git', args, { cwd: directory })).stdout,
    write: async (file: string, contents: string | Buffer) => {
      await mkdir(path.dirname(course.path(file)), { recursive: true });
      await writeFile(course.path(file), contents);
    },
    remove: (file: string) => rm(course.path(file), { recursive: true }),
  };
  await course.git('init', '--initial-branch=main');
  await setUp(course);
  await course.git('add', '--all');
  await course.git(...commitArgs, '-m', 'Base');
  await course.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const { capture } = createSandbox(directory);
  const source = { type: 'github' as const, repository: 'PrairieLearn/course', branch: 'main' };
  return { ...course, review: () => capture(source) };
}

it('captures the exact contents of new and edited files, and lists deleted ones', async () => {
  const course = await githubCourse(async ({ path, write }) => {
    await write('grade.sh', 'echo');
    await chmod(path('grade.sh'), 0o755);
    await write('old.html', 'old');
    await write('notes', 'a file');
  });
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
  await course.write('image.png', image);
  await course.write('empty.html', '');
  await course.write('grade.sh', 'echo changed');
  await course.remove('old.html');
  // A folder takes the place of a file.
  await course.remove('notes');
  await course.write('notes/week1.html', 'week 1');

  const review = await course.review();
  if (review.status !== 'saved') throw new Error(`Unexpected status: ${review.status}`);
  expect(review.contents).toEqual({
    'image.png': image,
    'empty.html': Buffer.alloc(0),
    'grade.sh': Buffer.from('echo changed'),
    'notes/week1.html': Buffer.from('week 1'),
  });
  expect(review.snapshot.deletions.map((file) => file.path).sort()).toEqual(['notes', 'old.html']);
});

it('has nothing to review when no contents changed', async () => {
  const course = await githubCourse(async ({ git, path, write }) => {
    await write('question.html', 'same');
    // The course has a submodule, which nobody touches.
    await git('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/library`);
    await mkdir(path('vendor/library'), { recursive: true });
  });
  await course.write('question.html', 'same');
  await chmod(course.path('question.html'), 0o755);
  expect(await course.review()).toEqual({
    status: 'unsupported',
    message: 'There are no course changes to review.',
  });
});

it('refuses a file over 50 MiB, but can shrink or delete one the course already has', async () => {
  const course = await githubCourse(({ write }) =>
    write('data.csv', Buffer.alloc(MAX_REVIEW_FILE_BYTES + 1)),
  );
  await course.write('data.csv', Buffer.alloc(MAX_REVIEW_FILE_BYTES + 2));
  expect(await course.review()).toEqual({
    status: 'unsupported',
    message: expect.stringContaining('data.csv is larger than 50 MiB'),
  });
  await course.write('data.csv', 'small');
  expect(await course.review()).toMatchObject({ contents: { 'data.csv': Buffer.from('small') } });
  await course.remove('data.csv');
  expect(await course.review()).toMatchObject({
    snapshot: { deletions: [{ path: 'data.csv' }] },
  });
});

it('refuses a folder with its own Git repository, since Git would leave out its files', async () => {
  const course = await githubCourse(({ write }) => write('question.html', 'question'));
  const refused = {
    status: 'unsupported',
    message: expect.stringMatching(/^widget\/? contains its own Git repository/),
  };
  await course.write('widget/widget.js', 'widget');
  await course.git('init', 'widget');
  expect(await course.review()).toEqual(refused);

  // Once it is staged, removing its .git directory is not enough.
  await course.git('-C', 'widget', 'add', '--all');
  await course.git('-C', 'widget', ...commitArgs, '-m', 'Widget');
  await course.git('add', 'widget');
  await course.remove('widget/.git');
  expect(await course.review()).toEqual(refused);

  await course.git('rm', '--cached', '-f', 'widget');
  expect(await course.review()).toMatchObject({
    contents: { 'widget/widget.js': Buffer.from('widget') },
  });
});

it('can delete a symlink or replace it with a copy of its folder, but not add or change one', async () => {
  const course = await githubCourse(async ({ path, write }) => {
    await write('shared/a.py', 'a');
    await symlink('shared', path('link'));
  });
  await course.remove('link');
  expect(await course.review()).toMatchObject({
    snapshot: { additions: [], deletions: [{ path: 'link' }] },
  });
  await course.write('link/a.py', 'a');
  expect(await course.review()).toMatchObject({
    snapshot: { additions: [{ path: 'link/a.py', size: 1 }], deletions: [{ path: 'link' }] },
  });

  await course.remove('link');
  await symlink('shared/a.py', course.path('link'));
  expect(await course.review()).toEqual({
    status: 'unsupported',
    message: expect.stringContaining('link is a symlink in the course'),
  });
  await course.git('checkout', 'link');
  await symlink('shared', course.path('new-link'));
  expect(await course.review()).toEqual({
    status: 'unsupported',
    message: expect.stringContaining('new-link is a symlink, which a review cannot add'),
  });
});
