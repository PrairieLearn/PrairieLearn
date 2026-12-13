import type { UIMessage } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  type ApprovalMode,
  type ConversationState,
  type RequestChangesResult,
  ReviewPartSchema,
  type UsageDecision,
  type UsageReport,
  emptyUsage,
} from '@prairielearn/course-agent-types';

import { CodexAppServerClient } from '../sandbox/codex.js';
import { SandboxTurn } from '../sandbox/turn.js';

import { summarizeReview } from './catch-up.js';
import { Conversation, CourseContextSchema, type MeteringState } from './conversation.js';

const sdk = vi.hoisted(() => ({
  finishTurn: () => {},
  completeResponse: (_requestId: string) => Promise.resolve(),
  /** The SDK's own gap before it calls back with a continuation. */
  continuationCallback: () => Promise.resolve(),
}));

vi.mock('agents', () => ({ callable: () => (method: unknown) => method }));

vi.mock('@cloudflare/ai-chat', () => ({
  AIChatAgent: class {
    messages: UIMessage[] = [];
    name = 'test-conversation';
    state: ConversationState = {
      status: 'offline',
      deadlineAt: null,
      workingSince: null,
      sandboxLost: false,
      reviewId: null,
      reviewAutoApproving: false,
      reviewWaitsForMessage: false,
      title: null,
      approvalMode: 'approval_required',
    };

    constructor(
      readonly ctx: unknown,
      readonly env: Env,
    ) {
      sdk.completeResponse = (requestId) => this.onChatResponse({ requestId });
    }

    setState(state: ConversationState) {
      this.state = state;
    }

    schedule = vi.fn(async () => ({}));
    scheduleEvery = vi.fn(async () => ({ id: 'keepalive' }));
    cancelSchedule = vi.fn(async () => {});
    sessions = {
      session: () => ({
        getHistory: async () => this.messages,
      }),
    };
    stash = vi.fn();
    persistMessages = vi.fn(async (messages: UIMessage[]) => {
      this.messages = structuredClone(messages);
    });

    saveMessages = vi.fn(async (update: (messages: UIMessage[]) => UIMessage[]) => {
      await this.persistMessages(update(this.messages));
      await this.onChatMessage(undefined, { requestId: 'saved' });
      return { status: 'completed' };
    });

    continueLastTurn = vi.fn(async (body?: Record<string, unknown>) => {
      await sdk.continuationCallback();
      await this.onChatMessage(undefined, { requestId: 'continuation', continuation: true, body });
      return { status: 'completed' };
    });

    async keepAliveWhile(fn: () => Promise<void>) {
      await fn();
    }

    async onChatResponse(_result: { requestId: string }) {
      return undefined;
    }

    async onChatMessage(_finish: unknown, _options: unknown): Promise<unknown> {
      throw new Error('The Conversation implementation supplies this hook');
    }
  },
}));
vi.mock('../monitoring.js', () => ({
  logEvent: vi.fn(),
  redactSecrets: (text: string) => text,
  reportError: vi.fn(),
  feedbackReporter: vi.fn(() => ({ report: vi.fn(() => 'feedback') })),
}));

// Title generation calls the provider directly; model requests here are the agent's own.
vi.mock('./title.js', () => ({ generateTitle: vi.fn(async () => null) }));
const { reportError } = await import('../monitoring.js');
const { generateTitle } = await import('./title.js');
vi.mock('../sandbox/turn.js', () => ({
  SandboxTurn: vi.fn(
    class {
      stream = new ReadableStream();
      private completion = Promise.withResolvers<Awaited<SandboxTurn['finished']>>();
      finished = this.completion.promise;
      stop = vi.fn(async () => {
        this.completion.resolve({ phase: 'execution', stopped: true });
      });

      constructor(
        _sandbox: unknown,
        _native: unknown,
        readonly options: ConstructorParameters<typeof SandboxTurn>[2],
      ) {
        sdk.finishTurn = () => this.completion.resolve({ phase: 'execution', stopped: false });
      }

      get messageId() {
        return this.options.messageId;
      }

      openStream = vi.fn(() => new ReadableStream());
    },
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  sdk.continuationCallback = () => Promise.resolve();
  vi.stubGlobal('scheduler', { wait: async () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(
  saved = new Map<string, unknown>(),
  telemetrySend?: (records: Record<string, unknown>[]) => Promise<void>,
) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: vi.fn((promise: Promise<unknown>) => {
      pending.push(promise);
    }),
    storage: {
      kv: {
        get: (key: string) => structuredClone(saved.get(key)),
        put: (key: string, value: unknown) => saved.set(key, structuredClone(value)),
        delete: (key: string) => saved.delete(key),
      },
    },
  };
  const sandbox = {
    isRunning: vi.fn(async () => true),
    prepare: vi.fn(),
    addCourseFiles: vi.fn(),
    advanceLocalBaseline: vi.fn(),
    stopProcesses: vi.fn(),
    checkpoint: vi.fn(async () => ({ id: 'checkpoint' })),
    destroy: vi.fn(),
    authorizeModel: vi.fn(async (_config: { executionId: string }) => {}),
    captureReview: vi.fn(async () => ({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'master',
      baseCommit: 'a'.repeat(40),
      additions: [],
      deletions: [{ path: 'question.html' }],
    })),
  };
  const env = {
    OPENAI_MODEL: 'test',
    SENTRY_ENVIRONMENT: 'staging',
    VERSION_METADATA: { id: 'rev-1', tag: '' },
    PL_SERVICE_URL: 'https://pl.test',
    PL_SERVICE_TOKEN: 'test-token',
    AGENT_TURN_SECONDS: '600',
    USER_IDLE_SECONDS: '60',
    CourseSandbox: {
      getByName: () => sandbox,
    },
    ...(telemetrySend ? { TELEMETRY: { send: telemetrySend } } : {}),
  } as unknown as Env;
  const conversation = new Conversation(ctx as unknown as DurableObjectState, env);
  if (!saved.has('conversation')) {
    conversation.initialize({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'master',
    });
  }
  return {
    conversation,
    saved,
    ctx,
    env,
    sandbox,
    flushTelemetry: () => Promise.all(pending),
  };
}

const expiresAt = '2026-10-27T04:00:00Z';

function decision(value: UsageDecision = { status: 'allowed' }) {
  return Response.json(value);
}

function modelResponse(inputTokens = 10_000, outputTokens = 2_000) {
  return new Response(
    `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: inputTokens, output_tokens: outputTokens } } })}\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

/**
 * Route PrairieLearn usage reports, requests to save and poll changes, and provider requests, to
 * handlers. By default PrairieLearn starts saving approved changes, and the save is published.
 */
function stubFetch(handlers: {
  usage: () => Promise<Response>;
  apply?: () => Promise<Response>;
  applied?: () => Promise<Response>;
  model?: (options: RequestInit) => Promise<Response>;
}) {
  const fetch = vi.fn(async (url: string | URL, options: RequestInit) => {
    if (String(url).endsWith('/usage')) return await handlers.usage();
    if (String(url).endsWith('/changes')) {
      return await (
        handlers.apply ?? (async () => Response.json({ status: 'started', jobSequenceId: '7' }))
      )();
    }
    if (String(url).includes('/changes/')) {
      return await (
        handlers.applied ??
        (async () => Response.json({ status: 'finished', result: approvedResult }))
      )();
    }
    return await (handlers.model ?? (async () => modelResponse()))(options);
  });
  vi.stubGlobal('fetch', fetch);
  return {
    fetch,
    reports: () =>
      fetch.mock.calls
        .filter(([url]) => String(url).endsWith('/usage'))
        .map(([, options]) => JSON.parse(options.body as string) as UsageReport),
  };
}

async function runningConversation(saved?: Map<string, unknown>) {
  const state = fixture(saved);
  const { conversation, sandbox } = state;
  await conversation.onStart();
  // Each turn submits a new message; a message already submitted is never sent again.
  await conversation.persistMessages([
    {
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'Edit this question' }],
    },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'initial' });
  const options = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await options.prepare();
  options.onThread('native-thread');
  options.onReady();
  options.onAccepted('native-turn');
  const { executionId } = sandbox.authorizeModel.mock.calls.at(-1)![0];
  return {
    ...state,
    /** Waits until the response is read and its usage recorded, as Codex's next request would. */
    request: async (body = '{}') => {
      const unreported = JSON.stringify(metering(state.saved)?.unreported ?? emptyUsage());
      const response = await conversation.proxyModelRequest(body, executionId);
      if (!response.ok) return response;
      const text = await response.text();
      await vi.waitFor(() => {
        if (JSON.stringify(metering(state.saved).unreported) === unreported) {
          throw new Error('Usage is not recorded yet');
        }
      });
      return new Response(text, { status: response.status, headers: response.headers });
    },
    startRequest: (body = '{}') => conversation.proxyModelRequest(body, executionId),
    search: (operations: number) => conversation.proxySearchRequest('{}', operations, executionId),
    finish: async () => {
      sdk.finishTurn();
      await sdk.completeResponse('initial');
      await vi.waitFor(() =>
        expect(['waiting_for_user', 'blocked']).toContain(conversation.state.status),
      );
    },
  };
}

function metering(saved: Map<string, unknown>) {
  return saved.get('metering') as MeteringState;
}

function freezeTime() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime('2026-10-27T03:10:00Z');
}

const reportedUsage = { ...emptyUsage(), inputTokens: 10_000, outputTokens: 2_000 };

it('keeps when a turn started from starting the sandbox until the turn ends', async () => {
  freezeTime();
  stubFetch({ usage: async () => decision() });
  const { conversation } = fixture();
  await conversation.onStart();
  await conversation.persistMessages([
    { id: 'user', role: 'user', parts: [{ type: 'text', text: 'Edit this question' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'initial' });
  expect(conversation.state).toMatchObject({
    status: 'starting',
    workingSince: '2026-10-27T03:10:00.000Z',
  });
  vi.setSystemTime('2026-10-27T03:10:20Z');
  const [, , options] = vi.mocked(SandboxTurn).mock.calls[0];
  await options.prepare();
  options.onReady();
  expect(conversation.state).toMatchObject({
    status: 'waiting_for_agent',
    workingSince: '2026-10-27T03:10:00.000Z',
  });
  sdk.finishTurn();
  await sdk.completeResponse('initial');
  await vi.waitFor(() => expect(conversation.state.status).toBe('waiting_for_user'));
  expect(conversation.state.workingSince).toBeNull();
});

it('checks with PrairieLearn once per decision window rather than before every request', async () => {
  freezeTime();
  const { reports } = stubFetch({ usage: async () => decision() });
  const state = await runningConversation();
  // The first request waits for a decision; later ones while it is recent do not.
  expect((await state.request()).status).toBe(200);
  expect((await state.request()).status).toBe(200);
  expect(reports()).toHaveLength(1);
  // Recorded usage schedules a flush, which also refreshes the decision.
  expect(state.conversation.schedule).toHaveBeenCalledWith(30, 'flushUsage', undefined, {
    idempotent: true,
  });
  vi.setSystemTime('2026-10-27T03:10:30Z');
  await state.conversation.flushUsage();
  vi.setSystemTime('2026-10-27T03:11:01Z');
  expect((await state.request()).status).toBe(200);
  await state.finish();
  expect(reports().map(({ usage }) => usage)).toEqual([
    emptyUsage(),
    { ...emptyUsage(), inputTokens: 20_000, outputTokens: 4_000 },
    reportedUsage,
  ]);
  expect(metering(state.saved)).toMatchObject({ pending: null, unreported: emptyUsage() });
});

it.each([
  { failure: 'network error', response: () => Promise.reject(new Error('PL unavailable')) },
  { failure: '5xx response', response: async () => new Response('Down', { status: 503 }) },
  // A configuration fault such as a rotated token, which recovers once it is fixed.
  { failure: 'rejection', response: async () => new Response('Unauthorized', { status: 401 }) },
])('resends the same report after a $failure', async ({ response }) => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockImplementationOnce(response)
    .mockImplementation(async () => decision());
  const { reports } = stubFetch({ usage });
  const state = await runningConversation();
  expect((await state.request()).status).toBe(200);
  vi.setSystemTime('2026-10-27T03:11:01Z');
  // Codex retries the 503, and the retry resends the pending report unchanged.
  expect((await state.request()).status).toBe(503);
  expect((await state.request()).status).toBe(200);
  expect(reports()[1].usage).toEqual(reportedUsage);
  expect(reports()[1]).toEqual(reports()[2]);
  expect(metering(state.saved)).toMatchObject({ pending: null, limitedUntil: null });
  await state.finish();
});

it('does not save a report that only asked for a decision for retry', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockImplementationOnce(async () => new Response(null, { status: 503 }))
    .mockImplementation(async () => decision());
  const { reports } = stubFetch({ usage });
  const state = await runningConversation();
  vi.setSystemTime('2026-10-27T03:11:01Z');
  expect((await state.request()).status).toBe(503);
  expect((await state.request()).status).toBe(200);
  expect(reports()[1].reportId).not.toBe(reports()[2].reportId);
  await state.finish();
});

it('passes the provider stream through unchanged and records its final usage', async () => {
  const body = [
    'data: {"type":"response.output_text.delta","delta":"Hi"}',
    'data: not json',
    'data: ' +
      JSON.stringify({
        type: 'response.completed',
        response: {
          usage: {
            input_tokens: 10_000,
            input_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 3_000 },
            output_tokens: 2_000,
            output_tokens_details: { reasoning_tokens: 500 },
          },
        },
      }),
    '',
  ].join('\n\n');
  const { reports } = stubFetch({
    usage: async () => decision(),
    model: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
  });
  const state = await runningConversation();
  expect(await (await state.request()).text()).toBe(body);
  await state.finish();
  expect(reports().at(-1)?.usage).toEqual({
    ...emptyUsage(),
    inputTokens: 10_000,
    cachedInputTokens: 6_000,
    cacheWriteInputTokens: 3_000,
    outputTokens: 2_000,
    reasoningTokens: 500,
  });
});

it('charges web search commands and refuses them as text once limited', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockResolvedValueOnce(decision({ status: 'limited', retryAt: expiresAt }));
  const { reports } = stubFetch({
    usage,
    model: async () => Response.json({ output: 'Results' }),
  });
  const state = await runningConversation();
  expect(await (await state.search(3)).json()).toEqual({ output: 'Results' });
  expect(metering(state.saved).unreported).toEqual({ ...emptyUsage(), webSearchCalls: 3 });
  vi.setSystemTime('2026-10-27T03:11:01Z');
  // A failed web request would end the turn, so a refusal is a result the agent can read.
  const refused = await state.search(1);
  expect(refused.status).toBe(200);
  expect(await refused.json()).toEqual({ output: expect.stringContaining('usage limit') });
  expect(reports()[1].usage).toEqual({ ...emptyUsage(), webSearchCalls: 3 });
  expect(metering(state.saved).unreported).toEqual(emptyUsage());
});

it('Stop aborts the running request and charges its estimate, without output it never streamed', async () => {
  const { conversation, saved, sandbox } = fixture();
  const { reports } = stubFetch({
    usage: async () => decision(),
    model: async ({ signal }) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            signal!.addEventListener('abort', () => controller.error(signal!.reason));
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  });
  await conversation.persistMessages([
    { id: 'user', role: 'user', parts: [{ type: 'text', text: 'Edit this question' }] },
  ]);
  const stop = new AbortController();
  await conversation.onChatMessage(undefined, { requestId: 'initial', abortSignal: stop.signal });
  const [, , options] = vi.mocked(SandboxTurn).mock.calls[0];
  await options.prepare();
  options.onReady();
  const { executionId } = sandbox.authorizeModel.mock.calls[0][0];
  await conversation.proxyModelRequest('{}', executionId);
  stop.abort();
  await sdk.completeResponse('initial');
  expect(vi.mocked(SandboxTurn).mock.results[0].value.stop).toHaveBeenCalledOnce();
  await vi.waitFor(() => {
    expect((saved.get('conversation') as { lifecycle: ConversationState }).lifecycle.status).toBe(
      'waiting_for_user',
    );
  });
  await vi.waitFor(() => expect(reports()).toHaveLength(2));
  expect(reports()[1].usage).toEqual({ ...emptyUsage(), inputTokens: 1 });
  expect(reportError).not.toHaveBeenCalled();
});

it('stops at the usage limit, and Resume clears it once PrairieLearn allows it, without continuing', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockImplementation(async () => decision({ status: 'limited', retryAt: expiresAt }));
  stubFetch({ usage });
  const state = await runningConversation();
  expect((await state.request()).status).toBe(200);
  // Past the decision window, the next request checks again and is limited.
  vi.setSystemTime('2026-10-27T03:11:01Z');
  expect((await state.request()).status).toBe(429);
  expect(vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop).toHaveBeenCalledOnce();
  await state.finish();
  const restored = fixture(state.saved).conversation;
  await restored.onStart();
  expect(restored.state).toMatchObject({
    status: 'blocked',
    reason: 'usage_limit',
    retryAt: expiresAt,
  });
  expect(await restored.resume()).toBe(true);
  expect(restored.state).toMatchObject({ status: 'blocked', reason: 'usage_limit' });
  // PrairieLearn can lift the limit before the saved reset time, such as after a limit increase.
  usage.mockImplementation(async () => decision());
  const turns = vi.mocked(SandboxTurn).mock.calls.length;
  expect(await restored.resume()).toBe(true);
  expect(vi.mocked(SandboxTurn).mock.calls).toHaveLength(turns);
  expect(restored.state.status).toBe('waiting_for_user');
  await restored.persistMessages([
    ...restored.messages,
    { id: 'continue', role: 'user', parts: [{ type: 'text', text: 'Continue' }] },
  ]);
  await restored.onChatMessage(undefined, { requestId: 'continue' });
  expect(vi.mocked(SandboxTurn).mock.calls).toHaveLength(turns + 1);
});

it('restarts the idle time on Resume, so the sandbox stays for the refused message', async () => {
  freezeTime();
  const gate = Promise.withResolvers<Response>();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockResolvedValueOnce(decision({ status: 'limited', retryAt: expiresAt }))
    .mockReturnValueOnce(gate.promise)
    .mockImplementation(async () => decision());
  stubFetch({ usage });
  const state = await runningConversation();
  const { conversation, sandbox, saved } = state;
  expect((await state.request()).status).toBe(200);
  vi.setSystemTime('2026-10-27T03:11:01Z');
  expect((await state.request()).status).toBe(429);
  await state.finish();
  await conversation.persistMessages([
    ...conversation.messages,
    { id: 'refused', role: 'user', parts: [{ type: 'text', text: 'Use SI units' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'refused' });
  const turns = vi.mocked(SandboxTurn).mock.calls.length;

  const { deadline } = saved.get('conversation') as {
    deadline: Parameters<Conversation['onDeadline']>[0];
  };
  // Advance time before Resume so the replacement idle deadline stays in the future when the
  // earlier callback fires.
  vi.setSystemTime('2026-10-27T03:11:30Z');
  const resumed = conversation.resume();
  vi.setSystemTime(Date.parse(deadline.at) + 1000);
  await conversation.onDeadline(deadline);
  gate.resolve(decision());
  expect(await resumed).toBe(true);
  expect(sandbox.checkpoint).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(turns + 1));
  expect(vi.mocked(SandboxTurn).mock.calls.at(-1)![2].input.text).toBe('Use SI units');
});

it('decides Resume only after reporting all unsent usage', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockImplementation(async () => decision({ status: 'limited', retryAt: expiresAt }));
  const { reports } = stubFetch({ usage });
  const { saved } = fixture();
  const pending: UsageReport = { reportId: 'retried', model: 'test', usage: reportedUsage };
  saved.set('metering', {
    unreported: { ...emptyUsage(), webSearchCalls: 3 },
    pending,
    limitedUntil: expiresAt,
  } satisfies MeteringState);
  const { conversation } = fixture(saved);
  await conversation.onStart();
  // The retried report is allowed, but the searches recorded after it reach the limit.
  expect(await conversation.resume()).toBe(true);
  expect(reports().map((report) => report.usage)).toEqual([
    reportedUsage,
    { ...emptyUsage(), webSearchCalls: 3 },
  ]);
  expect(metering(saved).limitedUntil).toBe(expiresAt);
  expect(conversation.state).toMatchObject({ status: 'blocked', reason: 'usage_limit' });
});

it('refuses messages while limited, and Resume after the reset sends them', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision({ status: 'limited', retryAt: expiresAt }))
    .mockImplementation(async () => decision());
  stubFetch({ usage });
  const { conversation, sandbox } = fixture();
  await conversation.onStart();
  for (const [id, text] of [
    ['first', 'Edit this question'],
    ['second', 'Use SI units'],
  ]) {
    await conversation.persistMessages([
      ...conversation.messages,
      { id, role: 'user', parts: [{ type: 'text', text }] },
    ]);
    await conversation.onChatMessage(undefined, { requestId: id });
  }
  expect(SandboxTurn).not.toHaveBeenCalled();
  expect(sandbox.prepare).not.toHaveBeenCalled();
  expect(generateTitle).not.toHaveBeenCalled();
  expect(conversation.state).toMatchObject({
    status: 'blocked',
    reason: 'usage_limit',
    retryAt: expiresAt,
  });
  vi.setSystemTime('2026-10-27T04:01:00Z');
  expect(await conversation.resume()).toBe(true);
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
  const { input } = vi.mocked(SandboxTurn).mock.calls[0][2];
  expect(input.text).toBe('Edit this question\n\nUse SI units');
  expect(input.catchUp).toBeUndefined();
  expect(generateTitle).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Edit this question' }),
  );
});

/** Submits a review from the running turn, as the agent's `request_changes` call does. */
function submitReview() {
  return vi.mocked(SandboxTurn).mock.calls.at(-1)![2].onReview!({
    threadId: 'native-thread',
    turnId: 'native-turn',
    callId: 'call',
    namespace: null,
    tool: 'request_changes',
    arguments: {},
  });
}

const approvedResult = {
  decision: 'approved',
  publication: { status: 'published' },
  sync: { status: 'succeeded' },
} satisfies RequestChangesResult;

it('under Always approve, shows each review in history before asking PrairieLearn to save it', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const submit = async (
    answer: () => Promise<Response>,
    approvalMode: ApprovalMode = 'always_approve',
  ) => {
    emit.mockClear();
    let seenWhileAsking: unknown;
    const { fetch } = stubFetch({
      usage: async () => decision(),
      apply: async () => {
        seenWhileAsking = {
          parts: emit.mock.calls.filter(([chunk]) => chunk.type === 'data-review').length,
          autoApproving: conversation.state.reviewAutoApproving,
          forCard: conversation.getReview(conversation.state.reviewId!),
          forSave: conversation.getReview(conversation.state.reviewId!, { forSave: true }),
        };
        return await answer();
      },
    });
    const { conversation } = await runningConversation();
    conversation.setApprovalMode(approvalMode);
    const reply = await submitReview();
    const part = emit.mock.calls.map(([chunk]) => chunk).find((c) => c.type === 'data-review');
    const requests = fetch.mock.calls.filter(([url]) => String(url).endsWith('/changes'));
    const review = conversation.getReview(conversation.state.reviewId!);
    return { conversation, reply, part, requests, seenWhileAsking, review };
  };

  const approved = await submit(async () =>
    Response.json({ status: 'started', jobSequenceId: '7' }),
  );
  const reviewId = approved.conversation.state.reviewId!;
  expect(approved.requests).toEqual([
    [
      new URL('https://pl.test/pl/api/course-agent/conversations/test-conversation/changes'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ reviewId }) }),
    ],
  ]);
  // PrairieLearn fetches the snapshot of changes marked approved while it answers; UI polls omit it.
  expect(approved.seenWhileAsking).toMatchObject({
    parts: 1,
    autoApproving: true,
    forCard: { kind: 'changes', running: true, snapshot: null },
    forSave: { kind: 'changes', running: true, snapshot: expect.any(Object) },
  });
  expect(approved.part).toHaveProperty('data', { reviewId });
  expect(approved.conversation.state.reviewAutoApproving).toBe(false);
  expect(approved.review).toMatchObject({ autoApproved: true, running: true, result: null });
  expect(approved.conversation.schedule).toHaveBeenCalledWith(
    2,
    'pollAppliedChanges',
    { reviewId, step: 0 },
    { idempotent: true },
  );

  expect(approved.reply).toMatchObject({
    success: true,
    text: expect.stringContaining('Saving and syncing the changes automatically'),
  });

  // A refusal or 4xx rejection leaves the review waiting for the instructor.
  // A 5xx request may have started the save, so it may or may not have happened.
  const refused = await submit(async () =>
    Response.json({ status: 'refused', message: 'You can no longer edit this course.' }),
  );
  expect(refused.conversation.state.reviewAutoApproving).toBe(false);
  expect(refused.review).toMatchObject({ autoApproved: false, running: false, result: null });
  const rejected = await submit(async () => new Response(null, { status: 409 }));
  expect(rejected.conversation.state.reviewAutoApproving).toBe(false);
  expect(rejected.review).toMatchObject({ autoApproved: false, running: false, result: null });
  const failed = await submit(async () => new Response(null, { status: 500 }));
  expect(failed.review).toMatchObject({
    running: false,
    result: { decision: 'approved', publication: { status: 'unknown' } },
  });
  expect(failed.reply).toMatchObject({
    success: true,
    text: expect.stringContaining('Automatic saving could not be confirmed'),
  });

  // Under Ask first the review waits for the instructor without asking PrairieLearn.
  const manual = await submit(
    async () => Response.json({ status: 'started', jobSequenceId: '7' }),
    'approval_required',
  );
  expect(manual.requests).toEqual([]);
  expect(manual.part).toHaveProperty('data', { reviewId: manual.conversation.state.reviewId });
  expect(manual.reply).toMatchObject({
    success: true,
    text: expect.stringContaining('Submitted the changes for instructor review'),
  });
  expect(refused.reply).toEqual(manual.reply);
});

it('polls a save until PrairieLearn finishes it, then delivers the result', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  let finished = false;
  stubFetch({
    usage: async () => decision(),
    applied: async () =>
      Response.json(
        finished ? { status: 'finished', result: approvedResult } : { status: 'running' },
      ),
  });
  const { conversation, finish } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await finish();
  expect(await conversation.decideReview(reviewId, { decision: 'approved' })).toEqual({
    decision: 'approved',
  });
  // A second click while it saves agrees with the first; a different decision is refused.
  expect(await conversation.decideReview(reviewId, { decision: 'approved' })).toEqual({
    decision: 'approved',
  });
  expect(await conversation.decideReview(reviewId, { decision: 'denied' })).toHaveProperty(
    'conflict',
  );
  expect(
    await conversation.decideReview(reviewId, { decision: 'denied', viaMessage: true }),
  ).toEqual({
    conflict:
      'This review was already approved, so your message was not sent. Send it again once Scout continues.',
  });
  vi.mocked(conversation.schedule).mockClear();
  await conversation.pollAppliedChanges({ reviewId, step: 0 });
  expect(conversation.schedule).toHaveBeenCalledWith(
    2,
    'pollAppliedChanges',
    { reviewId, step: 1 },
    { idempotent: true },
  );
  // A replayed earlier step does not schedule a duplicate poll.
  vi.mocked(conversation.schedule).mockClear();
  await conversation.pollAppliedChanges({ reviewId, step: 0 });
  expect(conversation.schedule).not.toHaveBeenCalled();
  expect(conversation.getReview(reviewId)).toMatchObject({
    running: true,
    result: null,
    snapshot: null,
  });

  finished = true;
  vi.mocked(SandboxTurn).mockClear();
  await conversation.pollAppliedChanges({ reviewId, step: 1 });
  expect(conversation.getReview(reviewId)).toMatchObject({
    running: false,
    result: approvedResult,
    snapshot: null,
  });
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
});

it('serializes overlapping decisions while waiting for PrairieLearn to start a save', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const gate = Promise.withResolvers<Response>();
  stubFetch({
    usage: async () => decision(),
    apply: () => gate.promise,
  });
  const { conversation, finish } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await finish();

  const first = conversation.decideReview(reviewId, { decision: 'approved' });
  const second = conversation.decideReview(reviewId, { decision: 'denied' });
  gate.resolve(
    Response.json({ status: 'refused', message: 'You can no longer edit this course.' }),
  );
  expect(await first).toEqual({ conflict: 'You can no longer edit this course.' });
  expect(await second).toEqual({ decision: 'denied' });
  expect(conversation.getReview(reviewId)).toMatchObject({
    running: false,
    result: { decision: 'denied' },
  });
});

it('retries polling failures until the 30-minute timeout settles unknown', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  freezeTime();
  stubFetch({
    usage: async () => decision(),
    applied: async () => new Response(null, { status: 500 }),
  });
  const { conversation, finish } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await finish();
  await conversation.decideReview(reviewId, { decision: 'approved' });
  vi.mocked(conversation.schedule).mockClear();

  await conversation.pollAppliedChanges({ reviewId, step: 0 });
  expect(conversation.schedule).toHaveBeenLastCalledWith(
    30,
    'pollAppliedChanges',
    { reviewId, step: 1 },
    { idempotent: true },
  );
  expect(conversation.getReview(reviewId)).toMatchObject({ running: true, result: null });

  vi.mocked(conversation.schedule).mockClear();
  vi.setSystemTime(Date.now() + 30 * 60 * 1000);
  await conversation.pollAppliedChanges({ reviewId, step: 1 });
  expect(conversation.getReview(reviewId)).toMatchObject({
    running: false,
    result: { decision: 'approved', publication: { status: 'unknown' } },
  });
  expect(conversation.schedule).not.toHaveBeenCalledWith(
    expect.any(Number),
    'pollAppliedChanges',
    expect.anything(),
    expect.anything(),
  );
});

it('rejects stale viaMessage retries once the denial is consumed by a message', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  stubFetch({ usage: async () => decision() });
  const { conversation, finish } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await finish();
  expect(
    await conversation.decideReview(reviewId, { decision: 'denied', viaMessage: true }),
  ).toEqual({ decision: 'denied' });
  expect(
    await conversation.decideReview(reviewId, { decision: 'denied', viaMessage: true }),
  ).toEqual({ decision: 'denied' });
  await conversation.persistMessages([
    ...conversation.messages,
    { id: 'after-deny', role: 'user', parts: [{ type: 'text', text: 'Do something else' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'after-deny' });
  vi.mocked(SandboxTurn).mock.calls.at(-1)![2].onAccepted('turn-after-deny');
  expect(
    await conversation.decideReview(reviewId, { decision: 'denied', viaMessage: true }),
  ).toHaveProperty('conflict');
});

it('recovers interrupted saves on restart and delivers unknown when no job was named', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  stubFetch({ usage: async () => decision(), apply: () => new Promise(() => {}) });
  const { conversation, saved, finish } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await finish();
  void conversation.decideReview(reviewId, { decision: 'approved' });

  const restarted = fixture(saved).conversation;
  await restarted.onStart();
  expect(restarted.getReview(reviewId)).toMatchObject({
    running: false,
    result: { decision: 'approved', publication: { status: 'unknown' } },
  });
  vi.mocked(SandboxTurn).mockClear();
  await restarted.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
  expect(vi.mocked(SandboxTurn).mock.calls[0][2].input.text).toContain('could not confirm');

  // Restarting after a job is named re-arms polling idempotently at the current step.
  stubFetch({ usage: async () => decision() });
  const named = await runningConversation();
  await submitReview();
  const namedId = named.conversation.state.reviewId!;
  await named.finish();
  await named.conversation.decideReview(namedId, { decision: 'approved' });
  const woken = fixture(named.saved).conversation;
  await woken.onStart();
  expect(woken.schedule).toHaveBeenCalledWith(
    0,
    'pollAppliedChanges',
    { reviewId: namedId, step: 0 },
    { idempotent: true },
  );
});

it("after Stop, sends an automatic approval with the next message but delivers the instructor's decision", async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});

  // Under Always approve, Stop while PrairieLearn is starting the save keeps the result waiting.
  const gate = Promise.withResolvers<Response>();
  stubFetch({ usage: async () => decision(), apply: () => gate.promise });
  const auto = await runningConversation();
  auto.conversation.setApprovalMode('always_approve');
  const submitting = submitReview();
  await vi.waitFor(() => expect(auto.conversation.state.reviewId).not.toBeNull());
  const autoReviewId = auto.conversation.state.reviewId!;
  await vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop();
  await sdk.completeResponse('initial');
  await vi.waitFor(() => expect(auto.conversation.state.status).toBe('waiting_for_user'));
  gate.resolve(Response.json({ status: 'started', jobSequenceId: '7' }));
  await submitting;
  vi.mocked(SandboxTurn).mockClear();

  await auto.conversation.pollAppliedChanges({ reviewId: autoReviewId, step: 0 });
  await auto.conversation.deliverWaitingResult();
  // Delivery claims the conversation synchronously, so it would no longer wait for the user.
  expect(auto.conversation.state).toMatchObject({
    status: 'waiting_for_user',
    reviewWaitsForMessage: true,
  });
  await auto.conversation.persistMessages([
    ...auto.conversation.messages,
    { id: 'next', role: 'user', parts: [{ type: 'text', text: 'Now fix the units too' }] },
  ]);
  await auto.conversation.onChatMessage(undefined, { requestId: 'next' });
  const options = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  expect(options.input.text).toContain('Now fix the units too');
  expect(options.input.text).toContain(summarizeReview(approvedResult));
  await options.prepare();
  options.onAccepted('next-turn');
  expect(auto.conversation.state.reviewId).toBeNull();

  stubFetch({ usage: async () => decision() });
  const manual = await runningConversation();
  await submitReview();
  const manualReviewId = manual.conversation.state.reviewId!;
  await vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop();
  await sdk.completeResponse('initial');
  await vi.waitFor(() => expect(manual.conversation.state.status).toBe('waiting_for_user'));
  vi.mocked(SandboxTurn).mockClear();
  await manual.conversation.decideReview(manualReviewId, { decision: 'approved' });
  await manual.conversation.pollAppliedChanges({ reviewId: manualReviewId, step: 0 });
  await manual.conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
});

/** A running conversation in course 1, whose action runs PrairieLearn answers with `run`. */
async function actionConversation(run: () => Promise<Response>) {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { fetch } = stubFetch({
    usage: async () => decision(),
    model: async () => await run(),
  });
  const state = await runningConversation();
  const { conversation } = state;
  conversation['setRecord']({
    ...conversation['record'],
    courseContext: { courseId: '1', courseTitle: 'Course', courseShortName: 'C' },
  });
  return {
    ...state,
    request: () => conversation['requestCourseAction'](labelRequest),
    reviewParts: () =>
      emit.mock.calls.flatMap(([chunk]) =>
        chunk.type === 'data-review' ? [ReviewPartSchema.parse(chunk.data)] : [],
      ),
    resultMarkers: () =>
      emit.mock.calls.flatMap(([chunk]) =>
        chunk.type === 'data-review-result' ? [chunk.data] : [],
      ),
    runs: () =>
      fetch.mock.calls
        .filter(([url]) => String(url).includes('/course_agent/tools/actions/'))
        .map(([url, options]) => ({ url: String(url), body: JSON.parse(options.body as string) })),
  };
}

const labelRequest = { action: 'add_students_to_label', input: { uids: ['a@example.com'] } };
const labelSummary = 'Added 1 student to the label "Extra time".';

it('asks the instructor for an action, runs it once approved, and delivers what happened', async () => {
  const { conversation, request, reviewParts, runs, finish } = await actionConversation(async () =>
    Response.json({ summary: labelSummary }),
  );
  expect(await request()).toMatchObject({
    success: true,
    text: expect.stringContaining('End your turn'),
  });
  const reviewId = conversation.state.reviewId!;
  expect(reviewParts()).toEqual([{ reviewId, action: 'add_students_to_label' }]);
  expect(await request()).toMatchObject({ success: false });
  expect(runs()).toEqual([]);
  await finish();

  expect(await conversation.decideReview(reviewId, { decision: 'approved' })).toEqual({
    decision: 'approved',
  });
  expect(runs()).toEqual([
    {
      url: 'https://pl.test/pl/course/1/course_agent/tools/actions/add_students_to_label',
      body: { input: labelRequest.input },
    },
  ]);
  // Repeats agree with the first decision and never run it again.
  expect(await conversation.decideReview(reviewId, { decision: 'approved' })).toEqual({
    decision: 'approved',
  });
  expect(await conversation.decideReview(reviewId, { decision: 'denied' })).toHaveProperty(
    'conflict',
  );
  expect(runs()).toHaveLength(1);

  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(2));
  const options = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  expect(options.input.text).toContain(labelSummary);
  await options.prepare();
  options.onAccepted('delivery-turn');
  expect(conversation.state.reviewId).toBeNull();
  // The card still shows the request and what happened once the agent has the result.
  expect(conversation.getReview(reviewId)).toEqual({
    id: reviewId,
    kind: 'action',
    ...labelRequest,
    autoApproved: false,
    running: false,
    result: { decision: 'approved', outcome: { status: 'succeeded', summary: labelSummary } },
  });
});

it('under Always approve, runs an action at once and replies with what happened', async () => {
  let answer = async () => Response.json({ summary: labelSummary });
  const { conversation, request, reviewParts, resultMarkers, runs } = await actionConversation(() =>
    answer(),
  );
  conversation.setApprovalMode('always_approve');

  expect(await request()).toEqual({ success: true, text: labelSummary });
  expect(conversation.state.reviewId).toBeNull();
  const [part] = reviewParts();
  expect(conversation.getReview(part.reviewId)).toMatchObject({
    autoApproved: true,
    result: { decision: 'approved', outcome: { status: 'succeeded' } },
  });
  expect(resultMarkers()).toMatchObject([{ reviewId: part.reviewId, inline: true }]);

  answer = async () =>
    Response.json({ message: 'The instructor needs Student Data Editor access.' }, { status: 400 });
  expect(await request()).toEqual({
    success: false,
    text: 'The action failed and changed nothing: The instructor needs Student Data Editor access.',
  });
  answer = async () => {
    throw new Error('The operation timed out');
  };
  expect(await request()).toMatchObject({
    success: false,
    text: expect.stringContaining('could not confirm whether the action ran'),
  });
  expect(runs()).toHaveLength(3);
  expect(conversation.state.reviewId).toBeNull();
});

it('under Always approve, shows the card before the action runs, and delivers its outcome after Stop', async () => {
  const answer = Promise.withResolvers<Response>();
  const { conversation, request, reviewParts, runs } = await actionConversation(
    () => answer.promise,
  );
  conversation.setApprovalMode('always_approve');
  const reply = request();
  await vi.waitFor(() => expect(runs()).toHaveLength(1));
  const [part] = reviewParts();
  expect(conversation.state.reviewId).toBe(part.reviewId);
  expect(conversation.getReview(part.reviewId)).toMatchObject({
    autoApproved: true,
    running: true,
    result: null,
  });
  expect(await request()).toMatchObject({
    success: false,
    text: expect.stringContaining('still in progress'),
  });

  await vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop();
  await sdk.completeResponse('initial');
  answer.resolve(Response.json({ summary: labelSummary }));
  await reply;
  expect(conversation.getReview(part.reviewId)).toMatchObject({
    running: false,
    result: { decision: 'approved', outcome: { status: 'succeeded', summary: labelSummary } },
  });
  await vi.waitFor(() => expect(conversation.state.status).toBe('waiting_for_user'));
  expect(conversation.state).toMatchObject({
    reviewId: part.reviewId,
    reviewWaitsForMessage: true,
  });
  await conversation.persistMessages([
    ...conversation.messages,
    { id: 'next', role: 'user', parts: [{ type: 'text', text: 'Did it work?' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'next' });
  expect(vi.mocked(SandboxTurn).mock.calls.at(-1)![2].input.text).toContain(labelSummary);
});

it('records an interrupted action as unknown when the object restarts while it runs', async () => {
  const answer = Promise.withResolvers<Response>();
  const { conversation, request, reviewParts, runs, saved } = await actionConversation(
    () => answer.promise,
  );
  conversation.setApprovalMode('always_approve');
  void request();
  await vi.waitFor(() => expect(runs()).toHaveLength(1));
  const [part] = reviewParts();

  const restored = fixture(saved).conversation;
  await restored.onStart();
  expect(restored.getReview(part.reviewId)).toMatchObject({
    running: false,
    result: { decision: 'approved', outcome: { status: 'unknown' } },
  });
  expect(restored.state.reviewId).toBe(part.reviewId);
});

it("keeps a review delivery's start time when it replaces a lost sandbox", async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  freezeTime();
  stubFetch({ usage: async () => decision() });
  const { conversation, sandbox } = await runningConversation();
  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop();
  await sdk.completeResponse('initial');
  await vi.waitFor(() => expect(conversation.state.status).toBe('waiting_for_user'));
  await conversation.decideReview(reviewId, { decision: 'approved' });
  await conversation.pollAppliedChanges({ reviewId, step: 0 });
  vi.setSystemTime('2026-10-27T03:11:00Z');
  // The delivery finds the container gone after claiming the conversation.
  sandbox.isRunning.mockImplementation(async () => {
    vi.setSystemTime('2026-10-27T03:11:30Z');
    return false;
  });
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(conversation.state.status).toBe('starting'));
  expect(conversation.state.workingSince).toBe('2026-10-27T03:11:00.000Z');
});

it('adds a message to the running turn only while the agent works', async () => {
  stubFetch({ usage: async () => decision() });
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const steer = vi.spyOn(CodexAppServerClient.prototype, 'steer').mockResolvedValue();
  const state = await runningConversation();
  const { conversation } = state;
  const message = {
    id: crypto.randomUUID(),
    text: 'Use SI units',
    location: { path: '/pl/course/1/question/2/preview', page: 'question.preview' },
  };
  expect(await conversation.steer(message)).toBe(true);
  expect(steer).toHaveBeenCalledWith(
    {
      tag: `steer:${message.id}`,
      text: 'Use SI units',
      page: expect.stringContaining('"question.preview"'),
    },
    { type: 'data-steer', id: `steer:${message.id}`, data: message },
  );

  // A review awaiting its result holds new input here as it does between turns.
  await submitReview();
  expect(conversation.state.reviewId).not.toBeNull();
  expect(await conversation.steer({ id: crypto.randomUUID(), text: 'One more' })).toBe(false);
  await state.finish();
  expect(await conversation.steer({ id: crypto.randomUUID(), text: 'After' })).toBe(false);
  expect(steer).toHaveBeenCalledOnce();
});

it('saves a review result while limited and delivers it once Resume clears the limit', async () => {
  freezeTime();
  const usage = vi.fn(async () => new Response(null, { status: 503 }));
  stubFetch({ usage });
  const { saved } = fixture();
  saved.set('conversation', {
    ...(saved.get('conversation') as object),
    review: {
      id: 'review',
      kind: 'changes',
      snapshot: {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit: 'a'.repeat(40),
        additions: [],
        deletions: [{ path: 'question.html' }],
      },
      result: null,
      waitsForResume: false,
    },
  });
  saved.set('metering', {
    unreported: emptyUsage(),
    pending: null,
    limitedUntil: expiresAt,
  } satisfies MeteringState);
  const { conversation } = fixture(saved);
  await conversation.onStart();
  expect(await conversation.decideReview('review', { decision: 'denied' })).toEqual({
    decision: 'denied',
  });
  // Delivery runs as a scheduled callback; while limited it starts no turn.
  await conversation.deliverWaitingResult();
  expect(SandboxTurn).not.toHaveBeenCalled();
  expect(conversation.state).toMatchObject({ status: 'blocked', reviewId: 'review' });
  // Even after the saved reset time, the limit stays until PrairieLearn can answer.
  vi.setSystemTime('2026-10-27T04:01:00Z');
  await expect(conversation.resume()).rejects.toThrow('did not answer');
  expect(metering(saved).limitedUntil).toBe(expiresAt);
  usage.mockImplementation(async () => decision());
  expect(await conversation.resume()).toBe(true);
  expect(conversation.schedule).toHaveBeenLastCalledWith(
    0,
    'deliverWaitingResult',
    undefined,
    expect.anything(),
  );
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
  const options = vi.mocked(SandboxTurn).mock.calls[0][2];
  expect(options.input.text).toContain('The instructor denied the submitted changes.');
  expect(metering(saved)).toMatchObject({ pending: null, limitedUntil: null });
});

it('runs a review delivery that races a new limit, and stops it at its first model request', async () => {
  freezeTime();
  stubFetch({ usage: async () => decision({ status: 'limited', retryAt: expiresAt }) });
  const { saved } = fixture();
  saved.set('conversation', {
    ...(saved.get('conversation') as object),
    review: {
      id: 'review',
      kind: 'changes',
      snapshot: {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit: 'a'.repeat(40),
        additions: [],
        deletions: [{ path: 'question.html' }],
      },
      result: null,
      waitsForResume: false,
    },
  });
  saved.set('metering', {
    unreported: reportedUsage,
    pending: null,
    limitedUntil: null,
  } satisfies MeteringState);
  const { conversation, sandbox } = fixture(saved);
  await conversation.onStart();
  expect(await conversation.decideReview('review', { decision: 'denied' })).toEqual({
    decision: 'denied',
  });
  // The delivery claims the conversation, then a report comes back limited before the SDK calls
  // back with the continuation.
  const callback = Promise.withResolvers<undefined>();
  sdk.continuationCallback = () => callback.promise;
  await conversation.deliverWaitingResult();
  await conversation.flushUsage();
  expect(metering(saved).limitedUntil).toBe(expiresAt);
  callback.resolve(undefined);
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
  const options = vi.mocked(SandboxTurn).mock.calls[0][2];
  await options.prepare();
  options.onThread('native-thread');
  options.onReady();
  options.onAccepted('native-turn');
  const { executionId } = sandbox.authorizeModel.mock.calls.at(-1)![0];
  expect((await conversation.proxyModelRequest('{}', executionId)).status).toBe(429);
  await sdk.completeResponse('continuation');
  await vi.waitFor(() =>
    expect(conversation.state).toMatchObject({ status: 'blocked', reason: 'usage_limit' }),
  );
});

it('charges the estimate when final usage never arrives', async () => {
  stubFetch({
    usage: async () => decision(),
    model: async () =>
      new Response('data: {"type":"response.output_text.delta","delta":"Hi"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  });
  const state = await runningConversation();
  await state.request();
  expect(metering(state.saved)).toMatchObject({
    limitedUntil: null,
    unreported: { inputTokens: 1, outputTokens: 1 },
  });
  // A restarted object schedules the unsent usage to be reported.
  const restored = fixture(state.saved).conversation;
  await restored.onStart();
  expect(restored.schedule).toHaveBeenCalledWith(0, 'flushUsage', undefined, { idempotent: true });
});

function controlledEventStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: (signal: AbortSignal) => {
      signal.addEventListener('abort', () => controller.error(signal.reason));
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
    /** Sends an event and lets the Worker read it. */
    send: async (value: unknown) => {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    /** Ends the stream and lets the Worker read the end. */
    close: async () => {
      controller.close();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

it('estimates a cut-off request from its size, its generating time and what it streamed', async () => {
  freezeTime();
  const dropped = controlledEventStream();
  const stalled = controlledEventStream();
  const model = vi
    .fn()
    .mockImplementationOnce(async ({ signal }: RequestInit) => dropped.response(signal!))
    .mockImplementationOnce(async ({ signal }: RequestInit) => stalled.response(signal!));
  const { reports } = stubFetch({ usage: async () => decision(), model });
  const state = await runningConversation();

  const first = await state.startRequest('x'.repeat(2_000));
  await dropped.send({ type: 'response.output_item.added', item: { type: 'reasoning' } });
  await dropped.send({ type: 'response.reasoning_summary_text.delta', delta: 'y'.repeat(40_000) });
  vi.setSystemTime('2026-10-27T03:10:03Z');
  // Streamed output beyond what 3 seconds of generating would estimate sets the floor.
  await dropped.send({ type: 'response.output_text.delta', delta: 'z'.repeat(4_000) });
  await dropped.close();
  await first.text();

  // A stream that stalls stays open until the turn ends, which charges it up to the cap.
  await state.startRequest('x'.repeat(2_000));
  await stalled.send({ type: 'response.output_item.added', item: { type: 'reasoning' } });
  vi.setSystemTime('2026-10-27T04:10:03Z');

  await state.finish();
  expect(reports().at(-1)?.usage).toEqual({
    ...emptyUsage(),
    inputTokens: 500 + 500,
    outputTokens: 1_000 + 16_000,
  });
});

it('reports usage recorded while a flush is in flight, even once that flush limits the turn', async () => {
  freezeTime();
  const gate = Promise.withResolvers<Response>();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockReturnValueOnce(gate.promise)
    .mockImplementation(async () => decision());
  const { reports } = stubFetch({ usage });
  const state = await runningConversation();
  expect((await state.request()).status).toBe(200);
  const flushed = state.conversation.flushUsage();
  expect((await state.request()).status).toBe(200);
  gate.resolve(decision({ status: 'limited', retryAt: expiresAt }));
  await flushed;
  await state.finish();
  await vi.waitFor(() => expect(reports()).toHaveLength(3));
  expect(reports().map((report) => report.usage)).toEqual([
    emptyUsage(),
    reportedUsage,
    reportedUsage,
  ]);
  expect(metering(state.saved)).toMatchObject({
    pending: null,
    unreported: emptyUsage(),
    limitedUntil: expiresAt,
  });
});

it('retries the turn-end report with backoff when PrairieLearn is unreachable', async () => {
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockRejectedValueOnce(new Error('PL unavailable'))
    .mockImplementation(async () => decision());
  const { reports } = stubFetch({ usage });
  const state = await runningConversation();
  expect((await state.request()).status).toBe(200);
  await state.finish();
  await vi.waitFor(() =>
    expect(state.conversation.schedule).toHaveBeenCalledWith(
      60,
      'flushUsage',
      { attempt: 1 },
      { idempotent: true },
    ),
  );
  await state.conversation.flushUsage({ attempt: 1 });
  expect(reports()[2]).toEqual(reports()[1]);
  expect(metering(state.saved)).toMatchObject({ pending: null, unreported: emptyUsage() });
});

it('keeps the course context when its timezone is not a zone name', () => {
  const course = { courseTitle: 'Calculus', courseShortName: 'MATH 101' };
  expect(CourseContextSchema.parse({ ...course, timezone: 'America/Chicago' })).toEqual({
    ...course,
    timezone: 'America/Chicago',
  });
  expect(CourseContextSchema.parse({ ...course, timezone: '../../etc/passwd' })).toEqual(course);
});

it('streams turn, message, model, search, tool, feedback, and review telemetry to Basin', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const emitted: Record<string, unknown>[] = [];
  const sinkSend = vi.fn(async (records: Record<string, unknown>[]) => {
    emitted.push(...records);
  });
  stubFetch({
    usage: async () => decision(),
    model: async () =>
      new Response(
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 10_000,
              input_tokens_details: { cached_tokens: 3_000, cache_write_tokens: 1_500 },
              output_tokens: 2_000,
              output_tokens_details: { reasoning_tokens: 500 },
            },
          },
        })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  });
  const state = fixture(new Map(), sinkSend);
  const { conversation, sandbox, flushTelemetry } = state;
  await conversation.onStart();
  const connection = { send: vi.fn() };
  await conversation.onConnect(connection as never, {
    request: new Request('https://agent.test', {
      headers: {
        'X-PL-User-Id': '4242',
        'X-PL-Course-Context': encodeURIComponent(
          JSON.stringify({ courseId: '101', courseTitle: 'CS 101', courseShortName: 'CS 101' }),
        ),
      },
    }),
  });
  await conversation.persistMessages([
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Create a new question' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'req-1' });
  const options = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await options.prepare();
  options.onThread('native-thread');
  options.onReady();
  options.onAccepted('native-turn');
  const { executionId } = sandbox.authorizeModel.mock.calls.at(-1)![0];

  const response = await conversation.proxyModelRequest('{}', executionId);
  await response.text();
  await vi.waitFor(() => expect(metering(state.saved).unreported.inputTokens).toBe(10_000));
  await conversation.proxySearchRequest('{}', 2, executionId);

  const native = vi.mocked(SandboxTurn).mock.calls.at(-1)![1] as unknown as {
    sendFeedback: (report: unknown) => string | null;
  };
  native.sendFeedback({
    task: 'Write question',
    kind: 'broken',
    impact: 'friction',
    description: 'Validator failed',
  });

  await submitReview();
  const reviewId = conversation.state.reviewId!;
  await conversation.decideReview(reviewId, { decision: 'denied' });

  await conversation.persistMessages([
    ...conversation.messages,
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'data-tool',
          id: 'tool:1',
          data: {
            v: 1,
            kind: 'command',
            status: 'completed',
            command: 'python3 validate.py',
            actions: [],
            exitCode: 0,
            output: { text: 'ok', omitted: 0 },
          },
        },
        { type: 'text', text: 'I drafted the question and submitted changes for review.' },
      ],
    },
  ]);

  sdk.finishTurn();
  await sdk.completeResponse('req-1');
  await vi.waitFor(() => expect(conversation.state.status).toBe('waiting_for_user'));
  await flushTelemetry();

  expect(emitted.every((e) => e.user_id === '4242' && e.course_id === '101')).toBe(true);
  expect(emitted.map((e) => e.event_type)).toEqual([
    'turn_started',
    'message',
    'model_request',
    'model_request',
    'agent_feedback',
    'review_decided',
    'turn_finished',
    'message',
    'tool_call',
  ]);
  expect(emitted.find((e) => e.event_type === 'turn_finished')).toMatchObject({
    ok: true,
    input_tokens: 10_000,
    input_tokens_cache_read: 3_000,
    input_tokens_cache_write: 1_500,
    output_tokens: 2_000,
    output_tokens_reasoning: 500,
    web_search_calls: 2,
  });
  const reviewDecided = emitted.find((e) => e.event_type === 'review_decided');
  expect(reviewDecided).toMatchObject({ name: 'changes', ok: true });
  expect(JSON.parse(String(reviewDecided?.payload_json))).toMatchObject({
    decision: 'denied',
    fileCount: 1,
  });
});

it('records estimated usage before turn_finished on Stop and emits error and restart recovery telemetry', async () => {
  const emitted: Record<string, unknown>[] = [];
  let failOnce = true;
  const flakySend = vi.fn(async (records: Record<string, unknown>[]) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('Basin unavailable');
    }
    emitted.push(...records);
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(reportError).mockReturnValue('sentry-err-77');
  const openStream = new ReadableStream<Uint8Array>();
  stubFetch({
    usage: async () => decision(),
    model: async () =>
      new Response(openStream, { headers: { 'Content-Type': 'text/event-stream' } }),
  });

  const stoppedState = fixture(new Map(), (records) => {
    emitted.push(...records);
    return Promise.resolve();
  });
  await stoppedState.conversation.onStart();
  await stoppedState.conversation.persistMessages([
    { id: 'u-stop', role: 'user', parts: [{ type: 'text', text: 'Stop mid-stream' }] },
  ]);
  await stoppedState.conversation.onChatMessage(undefined, { requestId: 'req-stop' });
  const stopOptions = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await stopOptions.prepare();
  stopOptions.onReady();
  const { executionId } = stoppedState.sandbox.authorizeModel.mock.calls.at(-1)![0];
  await stoppedState.conversation.proxyModelRequest('x'.repeat(800), executionId);
  const stopExecution = vi.mocked(SandboxTurn).mock.results.at(-1)!.value;
  stopExecution.completion.resolve({ phase: 'execution', stopped: true });
  await sdk.completeResponse('req-stop');
  await vi.waitFor(() => expect(stoppedState.conversation.state.status).toBe('waiting_for_user'));
  await stoppedState.flushTelemetry();

  const stopEvents = emitted.splice(0);
  expect(stopEvents.map((e) => e.event_type)).toEqual([
    'turn_started',
    'message',
    'model_request',
    'turn_finished',
  ]);
  expect(stopEvents[2]).toMatchObject({
    event_type: 'model_request',
    ok: false,
    input_tokens: 200,
  });
  expect(stopEvents[3]).toMatchObject({
    event_type: 'turn_finished',
    ok: false,
    input_tokens: 200,
  });

  const saved = new Map<string, unknown>();
  const state = fixture(saved, flakySend);
  const { conversation, flushTelemetry } = state;
  await conversation.onStart();
  await conversation.persistMessages([
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Run failing turn' }] },
  ]);
  await conversation.onChatMessage(undefined, { requestId: 'req-fail' });

  const finishCompletion = vi.mocked(SandboxTurn).mock.results.at(-1)!.value;
  finishCompletion.completion.resolve({
    phase: 'startup',
    stopped: false,
    error: new Error('Container crashed'),
  });
  await sdk.completeResponse('req-fail');
  await vi.waitFor(() => expect(conversation.state.status).toBe('blocked'));
  await flushTelemetry();

  const blocked = emitted.find((e) => e.event_type === 'conversation_blocked');
  expect(blocked).toMatchObject({ name: 'startup_failed', ok: false });
  expect(JSON.parse(String(blocked?.payload_json))).toMatchObject({
    sentryEventId: 'sentry-err-77',
  });

  const current = saved.get('conversation') as Record<string, unknown>;
  saved.set('review:rev-interrupted', {
    kind: 'action',
    action: 'issues_close',
    input: {},
    autoApproved: true,
    running: true,
    result: null,
  });
  saved.set('conversation', {
    ...current,
    lifecycle: { status: 'waiting_for_agent' },
    review: {
      id: 'rev-interrupted',
      kind: 'action',
      action: 'issues_close',
      result: null,
      waitsForResume: false,
    },
  });
  const restarted = fixture(saved, flakySend);
  await restarted.conversation.onStart();
  await restarted.flushTelemetry();

  expect(emitted.some((e) => e.event_type === 'conversation_recovered')).toBe(true);
  expect(
    emitted.some((e) => e.event_type === 'review_decided' && e.name === 'action' && e.ok === false),
  ).toBe(true);
  errorSpy.mockRestore();
});
