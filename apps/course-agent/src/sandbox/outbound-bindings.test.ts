import * as Sentry from '@sentry/cloudflare';
import { expect, it, vi } from 'vitest';

import { sentryOptions } from '../monitoring.js';

import { CourseAgentPreviewOutbound, CourseSandbox } from './sandbox.js';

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
      CourseAgentPreviewOutbound: loopback(),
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

it('routes a GitHub course, the model, and previews through native Fetchers', async () => {
  const { sandbox, intercepted } = createSandbox();

  await sandbox.prepare(
    { type: 'github', repository: 'Org/course', branch: 'main', model: 'gpt' },
    null,
  );
  await sandbox.authorizeModel({ model: 'gpt', conversationId: 'c', executionId: 'e' });
  await sandbox.authorizePreview({ conversationId: 'c', executionId: 'e' });

  expect(intercepted).toEqual([
    'repository.internal:80',
    'model.internal:80',
    'preview.internal:80',
  ]);
});

it('fetches static assets without credentials and forwards preview routes to Conversation', async () => {
  const proxyPreviewRequest = vi.fn(async () => new Response('<html>preview</html>'));
  const outbound = new CourseAgentPreviewOutbound(
    {
      props: { sandboxId: 's', conversationId: 'c', executionId: 'e' },
    } as unknown as ExecutionContext<{
      sandboxId: string;
      conversationId: string;
      executionId: string;
    }>,
    {
      PL_SERVICE_URL: 'https://pl.test',
      Conversation: { getByName: () => ({ proxyPreviewRequest }) },
    } as unknown as Env,
  );

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: {
        Location: '/assets/node_modules/abc/mathjax/tex-svg.js',
        'Set-Cookie': 'pl2_session=should_be_stripped',
      },
    }),
  );
  try {
    const assetRes = await outbound.fetch(
      new Request('http://preview.internal/node_modules/mathjax/tex-svg.js'),
    );
    expect(assetRes.status).toBe(302);
    expect(assetRes.headers.get('Set-Cookie')).toBeNull();
    expect(assetRes.headers.get('Location')).toBe(
      'http://preview.internal/assets/node_modules/abc/mathjax/tex-svg.js',
    );
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(proxyPreviewRequest).not.toHaveBeenCalled();

    const wrongHost = await outbound.fetch(new Request('http://example.com/assets/app.js'));
    expect(wrongHost.status).toBe(403);

    const tripleSlash = await outbound.fetch(
      new Request('http://preview.internal///evil.example.com/assets/app.js'),
    );
    expect(tripleSlash.status).toBe(403);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const previewRes = await outbound.fetch(
      new Request(
        'http://preview.internal/pl/course/1/course_agent/tools/question/5/preview?variant_id=9',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: '__action=grade&ans=42',
        },
      ),
    );
    expect(previewRes.status).toBe(200);
    expect(proxyPreviewRequest).toHaveBeenCalledOnce();
    const [forwarded, execId] = proxyPreviewRequest.mock.calls[0] as unknown as [
      { method: string; pathAndSearch: string; contentType: string | null; body: ArrayBuffer },
      string,
    ];
    expect(execId).toBe('e');
    expect(forwarded.method).toBe('POST');
    expect(forwarded.pathAndSearch).toBe(
      '/pl/course/1/course_agent/tools/question/5/preview?variant_id=9',
    );
    expect(new TextDecoder().decode(forwarded.body)).toBe('__action=grade&ans=42');
  } finally {
    fetchSpy.mockRestore();
  }
});
