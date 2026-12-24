import * as Sentry from '@sentry/cloudflare';
import { expect, it, onTestFinished, vi } from 'vitest';

import { sentryOptions } from '../monitoring.js';

import { CourseAgentGitHubOutbound, CourseSandbox } from './sandbox.js';

// workerd's loopback bindings create native Fetchers, and Container methods reject any other
// object, including a Proxy around one. Track the Fetchers the bindings created to check the same.
const { workerExports, isFetcher } = vi.hoisted(() => {
  const fetchers = new WeakSet<object>();
  // Like workerd's service stubs, these answer every property, which is how Sentry recognizes them.
  const loopback = () =>
    new Proxy(
      (options: unknown) => {
        const fetcher = { options, fetch: async () => new Response() };
        fetchers.add(fetcher);
        return fetcher;
      },
      { get: (target, property) => Reflect.get(target, property) ?? (() => {}) },
    );
  return {
    workerExports: {
      CourseAgentGitHubOutbound: loopback(),
      CourseAgentModelOutbound: loopback(),
    },
    isFetcher: (value: unknown) =>
      typeof value === 'object' && value !== null && fetchers.has(value),
  };
});

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: DurableObjectState,
      readonly env: Env,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: Env,
    ) {}
  },
  exports: workerExports,
}));
vi.mock('@cloudflare/sandbox', () => ({
  DirectoryBackup: vi.fn(),
  Files: class {
    writeFile = vi.fn();
  },
}));

function createSandbox() {
  const intercepted: string[] = [];
  const container = {
    running: false,
    images: { courseAgent: 'course-agent' },
    start: vi.fn(),
    setInactivityTimeout: vi.fn(),
    // The workspace mount script prints the filesystem it mounted.
    exec: async (args: string[]) => ({
      output: async () => ({
        exitCode: 0,
        stdout: new TextEncoder().encode(args[0] === 'sh' ? 'ext4' : ''),
      }),
    }),
    interceptOutboundHttp: async (host: string, fetcher: unknown) => {
      if (!isFetcher(fetcher)) {
        throw new TypeError(
          "Failed to execute 'interceptOutboundHttp' on 'Container': parameter 2 is not of type 'Fetcher'.",
        );
      }
      intercepted.push(host);
    },
  };
  // Wrapped as worker.ts exports it, so Sentry instruments the context (including ctx.exports) as
  // it does in production.
  const InstrumentedSandbox = Sentry.instrumentDurableObjectWithSentry(
    sentryOptions,
    CourseSandbox,
  );
  const sandbox = new InstrumentedSandbox(
    {
      id: { name: 'sandbox-id', toString: () => 'sandbox-id' },
      container,
      exports: workerExports,
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
      waitUntil: () => {},
    } as unknown as DurableObjectState,
    {
      SANDBOX_INSTANCE_TYPE: 'standard-2',
      VERSION_METADATA: { id: 'test' },
    } as unknown as Env,
  );
  return { sandbox, intercepted };
}

it('routes a GitHub course and the model through native Fetchers', async () => {
  const { sandbox, intercepted } = createSandbox();

  await sandbox.prepare(
    { type: 'github', repository: 'Org/course', branch: 'main', model: 'gpt' },
    null,
  );
  await sandbox.authorizeModel({ model: 'gpt', conversationId: 'c', executionId: 'e' });

  expect(intercepted).toEqual(['repository.internal:80', 'model.internal:80']);
});

it('serves Git reads of the course repository only while a turn is active', async () => {
  const hasActiveTurn = vi.fn(async () => true);
  const props = { repository: 'Org/course', conversationId: 'c' };
  const proxy = new CourseAgentGitHubOutbound(
    { props } as unknown as ExecutionContext<typeof props>,
    {
      GITHUB_READ_TOKEN: 'test',
      Conversation: { getByName: () => ({ hasActiveTurn }) },
    } as unknown as Env,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response()),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const post = async (path: string) => {
    const request = new Request(`http://repository.internal/${path}`, { method: 'POST' });
    return (await proxy.fetch(request)).status;
  };
  expect(await post('Org/course.git/git-upload-pack')).toBe(200);
  expect(await post('Org/course.git/git-receive-pack')).toBe(403);
  expect(await post('Org/other.git/git-upload-pack')).toBe(403);
  hasActiveTurn.mockResolvedValue(false);
  expect(await post('Org/course.git/git-upload-pack')).toBe(403);
});
