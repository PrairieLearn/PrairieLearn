import * as Sentry from '@sentry/cloudflare';
import { expect, it, vi } from 'vitest';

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
  await sandbox.authorizeRepository({
    source: { type: 'github', repository: 'Org/course', branch: 'main' },
    conversationId: 'c',
    executionId: 'e',
    refreshViewer: false,
    initial: true,
  });
  await sandbox.authorizeModel({ model: 'gpt', conversationId: 'c', executionId: 'e' });

  expect(intercepted).toEqual(['repository.internal:80', 'model.internal:80']);
});

it('only forwards a Viewer fetch from the trusted refresh process', async () => {
  const props = {
    repository: 'Org/course',
    executionId: 'e',
    conversationId: 'c',
    refreshToken: 'trusted',
  };
  const canReadRepository = vi.fn(async (_executionId: string, refresh: boolean) => refresh);
  const proxy = new CourseAgentGitHubOutbound(
    { props } as unknown as ExecutionContext<typeof props>,
    {
      GITHUB_READ_TOKEN: 'test',
      Conversation: { getByName: () => ({ canReadRepository }) },
    } as unknown as Env,
  );
  const upstream = vi.fn(async (_url: URL, _init: RequestInit) => new Response());
  vi.stubGlobal('fetch', upstream);
  try {
    const url = 'http://repository.internal/Org/course.git';
    const discovery = `${url}/info/refs?service=git-upload-pack`;
    const read = `${url}/git-upload-pack`;
    expect((await proxy.fetch(new Request(discovery))).status).toBe(403);
    const invalid = new Request(read, {
      method: 'POST',
      headers: { 'X-Scout-Refresh': 'wrong' },
    });
    expect((await proxy.fetch(invalid)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const headers = { 'X-Scout-Refresh': props.refreshToken };
    expect((await proxy.fetch(new Request(discovery, { headers }))).status).toBe(200);
    expect((await proxy.fetch(new Request(read, { method: 'POST', headers }))).status).toBe(200);
    expect(canReadRepository).toHaveBeenLastCalledWith('e', true);
    expect(new Headers(upstream.mock.calls[0][1].headers).has('X-Scout-Refresh')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
