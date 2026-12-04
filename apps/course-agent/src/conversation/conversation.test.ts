import type { UIMessage } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  type ActionResult,
  type ConversationState,
  type RequestChangesResult,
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
  failTurn: (_error: Error) => {},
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
vi.mock('../monitoring.js', () => ({ logEvent: vi.fn(), reportError: vi.fn() }));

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
        sdk.failTurn = (error) =>
          this.completion.resolve({ phase: 'startup', stopped: false, error });
      }

      get messageId() {
        return this.options.messageId;
      }

      openStream = vi.fn(() => new ReadableStream());
    },
  ),
}));

const deniedResult = {
  kind: 'changes',
  decision: 'denied',
  publication: { status: 'not_attempted' },
  sync: { status: 'not_attempted' },
} satisfies RequestChangesResult;

beforeEach(() => {
  vi.clearAllMocks();
  sdk.continuationCallback = () => Promise.resolve();
  vi.stubGlobal('scheduler', { wait: async () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(saved = new Map<string, unknown>()) {
  const ctx = {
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
    writeCourseData: vi.fn(async (dataset: string, rows: ReadableStream<Uint8Array>) => {
      await new Response(rows).text();
      return `/workspace/session/course-data/${dataset}.jsonl`;
    }),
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
    PL_SERVICE_URL: 'https://pl.test',
    PL_SERVICE_TOKEN: 'test-token',
    AGENT_TURN_SECONDS: '600',
    USER_IDLE_SECONDS: '60',
    CourseSandbox: {
      getByName: () => sandbox,
    },
  } as unknown as Env;
  const conversation = new Conversation(ctx as unknown as DurableObjectState, env);
  if (!saved.has('conversation')) {
    conversation.initialize({
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'master',
    });
  }
  return { conversation, saved, ctx, env, sandbox };
}

const expiresAt = '2026-10-27T04:00:00Z';

function decision(value: UsageDecision = { status: 'allowed' }) {
  return Response.json(value);
}

function modelResponse(inputTokens = 10_000, outputTokens = 2_000) {
  return Response.json({ usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
}

/** Like PrairieLearn, reads submissions only with a review ID, and other datasets without one. */
function courseDataResponse(url: string | URL, options: RequestInit) {
  if (
    String(url).endsWith('/submissions') &&
    !new Headers(options.headers).has('X-Course-Agent-Review')
  ) {
    return Response.json({ message: 'Approval required', approvalRequired: true }, { status: 403 });
  }
  return new Response('{"id":"1"}\n');
}

/**
 * Route PrairieLearn usage reports, auto-approval requests, course data reads, and provider
 * requests, to handlers.
 */
function stubFetch(handlers: {
  usage: () => Promise<Response>;
  review?: () => Promise<Response>;
  model?: (options: RequestInit) => Promise<Response>;
}) {
  const fetch = vi.fn(async (url: string | URL, options: RequestInit) => {
    if (String(url).endsWith('/usage')) return await handlers.usage();
    if (String(url).includes('/course_agent/data/')) return courseDataResponse(url, options);
    if (String(url).endsWith('/request-auto-approval')) {
      return await (handlers.review ?? (async () => Response.json({ approved: false })))();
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
    request: async () => {
      const unreported = JSON.stringify(metering(state.saved)?.unreported ?? emptyUsage());
      const response = await conversation.proxyModelRequest('{}', executionId);
      if (!response.ok) return response;
      const text = await response.text();
      await vi.waitFor(() => {
        if (JSON.stringify(metering(state.saved).unreported) === unreported) {
          throw new Error('Usage is not recorded yet');
        }
      });
      return new Response(text, { status: response.status, headers: response.headers });
    },
    startRequest: () => conversation.proxyModelRequest('{}', executionId),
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
  vi.setSystemTime('2026-10-27T03:11:01Z');
  // Codex retries the 503, and the retry resends the pending report unchanged.
  expect((await state.request()).status).toBe(503);
  expect((await state.request()).status).toBe(200);
  expect(reports()[1]).toEqual(reports()[2]);
  expect(metering(state.saved)).toMatchObject({ pending: null, limitedUntil: null });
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

it('Stop aborts the running request and charges its estimate', async () => {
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
  expect(reports()[1].usage).toEqual({ ...emptyUsage(), inputTokens: 1, outputTokens: 16_000 });
  expect(reportError).not.toHaveBeenCalled();
});

it('stops at the hourly limit, and Resume after the reset clears it without continuing', async () => {
  freezeTime();
  const usage = vi
    .fn()
    .mockResolvedValueOnce(decision())
    .mockResolvedValueOnce(decision({ status: 'limited', retryAt: expiresAt }))
    .mockImplementation(async () => decision());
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
  expect(await restored.resume()).toBe(false);
  vi.setSystemTime('2026-10-27T04:01:00Z');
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
  kind: 'changes',
  decision: 'approved',
  publication: { status: 'published' },
  sync: { status: 'succeeded' },
} satisfies RequestChangesResult;

it('shows each review in history before asking PrairieLearn to auto-approve it', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const submit = async (answer: () => Promise<Response>) => {
    emit.mockClear();
    let seenWhileAsking: unknown;
    const { fetch } = stubFetch({
      usage: async () => decision(),
      review: async () => {
        seenWhileAsking = {
          parts: emit.mock.calls.filter(([chunk]) => chunk.type === 'data-review').length,
          autoApproving: conversation.state.reviewAutoApproving,
        };
        return await answer();
      },
    });
    const { conversation } = await runningConversation();
    const reply = await submitReview();
    const part = emit.mock.calls.map(([chunk]) => chunk).find((c) => c.type === 'data-review');
    const reports = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/request-auto-approval'),
    );
    return { conversation, reply, part, reports, seenWhileAsking };
  };

  const approved = await submit(async () => Response.json({ approved: true }));
  const reviewId = approved.conversation.state.reviewId!;
  expect(approved.reports).toEqual([
    [
      new URL(
        `https://pl.test/pl/api/course-agent/conversations/test-conversation/reviews/${reviewId}/request-auto-approval`,
      ),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ kind: 'changes' }) }),
    ],
  ]);
  expect(approved.seenWhileAsking).toEqual({ parts: 1, autoApproving: true });
  expect(approved.part).toHaveProperty('data', { reviewId, kind: 'changes' });
  expect(approved.conversation.state.reviewAutoApproving).toBe(false);

  // A refused or failed request leaves the review waiting for the instructor, with the same reply.
  for (const answer of [
    async () => Response.json({ approved: false }),
    async () => new Response(null, { status: 500 }),
  ]) {
    const asked = await submit(answer);
    expect(asked.seenWhileAsking).toEqual({ parts: 1, autoApproving: true });
    expect(asked.conversation.state.reviewAutoApproving).toBe(false);
    expect(asked.reply).toEqual(approved.reply);
  }
});

it("after Stop, sends an automatic approval with the next message but delivers the instructor's decision", async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const stopAfterReview = async () => {
    stubFetch({ usage: async () => decision() });
    const { conversation } = await runningConversation();
    await submitReview();
    const reviewId = conversation.state.reviewId!;
    await vi.mocked(SandboxTurn).mock.results.at(-1)!.value.stop();
    await sdk.completeResponse('initial');
    await vi.waitFor(() => expect(conversation.state.status).toBe('waiting_for_user'));
    vi.mocked(SandboxTurn).mockClear();
    return { conversation, reviewId };
  };

  const auto = await stopAfterReview();
  auto.conversation.recordReviewResult(auto.reviewId, { ...approvedResult, autoApproved: true });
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

  const manual = await stopAfterReview();
  manual.conversation.recordReviewResult(manual.reviewId, approvedResult);
  await manual.conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledOnce());
});

/** A running conversation whose agent reads course data, as its `get_course_data` calls do. */
async function dataConversation(review?: () => Promise<Response>) {
  const { fetch } = stubFetch({ usage: async () => decision(), review });
  const { saved } = fixture();
  saved.set('conversation', {
    ...(saved.get('conversation') as object),
    courseContext: { courseId: '1', courseTitle: 'Course', courseShortName: 'C 1' },
  });
  const state = await runningConversation(saved);
  const { conversation } = state;
  return {
    ...state,
    read: (dataset: string) => conversation['getCourseData']({ dataset, select: ['id'] }),
    /** The review ID each read of submissions named, in order. */
    submissionReads: () =>
      fetch.mock.calls
        .filter(([url]) => String(url).endsWith('/course_agent/data/submissions'))
        .map(([, options]) => new Headers(options.headers).get('X-Course-Agent-Review')),
    /** Sends the instructor's next message, which starts a turn. */
    nextTurn: async () => {
      await conversation.persistMessages([
        ...conversation.messages,
        { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: 'And now?' }] },
      ]);
      await conversation.onChatMessage(undefined, { requestId: 'next' });
    },
  };
}

it('asks before a student data read, and runs it once approved, as the next turn starts', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { conversation, sandbox, finish, read, submissionReads } = await dataConversation();

  expect(await read('assessments')).toMatchObject({ success: true });
  expect(emit.mock.calls.some(([chunk]) => chunk.type === 'data-review')).toBe(false);

  const [asked, parallel] = await Promise.all([read('submissions'), read('submissions')]);
  expect(asked).toMatchObject({ success: true, text: expect.stringContaining('End your turn') });
  expect(parallel).toMatchObject({ success: false });
  const reviewId = conversation.state.reviewId!;
  expect(emit.mock.calls.map(([chunk]) => chunk).filter((c) => c.type === 'data-review')).toEqual([
    { type: 'data-review', id: reviewId, data: { reviewId, kind: 'data_access' } },
  ]);
  expect(conversation.getReview(reviewId)).toEqual({ id: reviewId, kind: 'data_access' });
  expect(sandbox.writeCourseData).toHaveBeenCalledOnce();
  // A file review's result would tell the agent something the instructor did not decide.
  expect(conversation.recordReviewResult(reviewId, deniedResult)).toBe(false);

  await finish();
  // The sandbox shut down while the agent waited, so the next turn restores it before reading.
  vi.spyOn(CodexAppServerClient.prototype, 'close').mockImplementation(() => {});
  await conversation['backupAndShutdown']();
  expect(conversation.state.status).toBe('offline');
  expect(
    conversation.recordReviewResult(reviewId, { kind: 'data_access', decision: 'approved' }),
  ).toBe(true);
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(2));
  const delivery = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await delivery.prepare();
  expect(sandbox.writeCourseData).toHaveBeenCalledOnce();
  await delivery.beforeSubmit!();
  expect(sandbox.prepare).toHaveBeenCalledTimes(2);
  expect(sandbox.writeCourseData).toHaveBeenLastCalledWith('submissions', expect.anything());
  expect(sandbox.prepare.mock.invocationCallOrder[1]).toBeLessThan(
    sandbox.writeCourseData.mock.invocationCallOrder.at(-1)!,
  );
  expect(submissionReads()).toEqual([null, null, reviewId]);
  expect(delivery.input.text).toContain('The instructor approved your student data read.');
  expect(delivery.input.text).toContain('Wrote 1 rows');
});

it('runs a student data read in the same call when PrairieLearn approves it automatically', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  // PrairieLearn records the approval and sends its result before answering the request.
  const { conversation, finish, read, submissionReads } = await dataConversation(async () => {
    conversation.recordReviewResult(conversation.state.reviewId!, {
      kind: 'data_access',
      decision: 'approved',
      autoApproved: true,
    });
    await conversation.deliverWaitingResult();
    return Response.json({ approved: true });
  });

  expect(await read('submissions')).toMatchObject({
    success: true,
    text: expect.stringContaining('Wrote 1 rows'),
  });
  const [unapproved, approved] = submissionReads();
  expect(unapproved).toBeNull();
  expect(approved).not.toBeNull();
  expect(conversation.state.reviewId).toBeNull();

  await finish();
  await conversation.deliverWaitingResult();
  expect(SandboxTurn).toHaveBeenCalledOnce();
});

it('keeps an approved read for the retry when the delivery fails before Codex accepts it', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  vi.spyOn(CodexAppServerClient.prototype, 'close').mockImplementation(() => {});
  const { conversation, finish, read, submissionReads } = await dataConversation();
  await read('submissions');
  const reviewId = conversation.state.reviewId!;
  await finish();
  conversation.recordReviewResult(reviewId, { kind: 'data_access', decision: 'approved' });
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(2));
  const failed = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await failed.prepare();
  sdk.failTurn(new Error('Thread resume failed'));
  await sdk.completeResponse('continuation');
  await vi.waitFor(() => expect(conversation['active']).toBeNull());
  expect(conversation.state.status).toBe('blocked');
  expect(submissionReads()).toEqual([null]);

  expect(await conversation.resume()).toBe(true);
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(3));
  const retry = vi.mocked(SandboxTurn).mock.calls.at(-1)![2];
  await retry.prepare();
  await retry.beforeSubmit!();
  expect(submissionReads()).toEqual([null, reviewId]);
  expect(retry.input.text).toContain('Wrote 1 rows');
});

it('does not ask in the next turn for a read from a turn stopped while it waited', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { conversation, read } = await dataConversation();
  const original = conversation['active'];
  const pending = read('submissions');
  // A later turn replaced the stopped one while PrairieLearn answered the read.
  conversation['active'] = { ...original! };
  expect(await pending).toMatchObject({ success: false });
  expect(conversation.state.reviewId).toBeNull();
  expect(emit.mock.calls.some(([chunk]) => chunk.type === 'data-review')).toBe(false);
});

it('tells a parallel student data read to call again while another is approved automatically', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { conversation, read } = await dataConversation(async () => {
    conversation.recordReviewResult(conversation.state.reviewId!, {
      kind: 'data_access',
      decision: 'approved',
      autoApproved: true,
    });
    return Response.json({ approved: true });
  });
  const [first, second] = await Promise.all([read('submissions'), read('submissions')]);
  expect(first).toMatchObject({ success: true, text: expect.stringContaining('Wrote 1 rows') });
  expect(second).toEqual({
    success: false,
    text: 'Another request is in progress. Call again once it finishes.',
  });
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
  conversation.recordReviewResult(reviewId, approvedResult);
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

it('replies with an auto-approved action outcome, and delivers an asked-for one in a later turn', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const request = { action: 'student_labels_add_students', input: { uids: ['a@example.com'] } };
  const outcome = (decision: 'approved' | 'denied'): ActionResult => ({
    kind: 'action',
    ...request,
    decision,
    ...(decision === 'approved'
      ? { outcome: { status: 'succeeded', summary: 'Added 1 student to the label "Extra time".' } }
      : {}),
  });
  let autoApprove: boolean | 'refuse' = 'refuse';
  // Under auto-approve, PrairieLearn runs the action and posts its outcome before answering.
  const { conversation, finish } = await dataConversation(async () => {
    if (autoApprove === 'refuse') {
      return Response.json(
        { message: 'The instructor needs Student Data Editor access.' },
        { status: 400 },
      );
    }
    if (!autoApprove) return Response.json({ approved: false });
    conversation.recordReviewResult(conversation.state.reviewId!, outcome('approved'));
    return Response.json({ approved: true });
  });
  const requestAction = () => conversation['requestCourseAction'](request);
  const reviewParts = () =>
    emit.mock.calls.map(([chunk]) => chunk).filter((c) => c.type === 'data-review');

  expect(await requestAction()).toEqual({
    success: false,
    text: 'The instructor needs Student Data Editor access.',
  });
  expect(conversation.state.reviewId).toBeNull();
  expect(reviewParts()).toEqual([]);

  autoApprove = true;
  expect(await requestAction()).toEqual({
    success: true,
    text: 'The action ran: Added 1 student to the label "Extra time".',
  });
  expect(conversation.state.reviewId).toBeNull();
  expect(reviewParts()).toMatchObject([
    {
      data: {
        kind: 'action',
        summary: expect.stringContaining('it ran: Added 1 student to the label "Extra time".'),
      },
    },
  ]);

  autoApprove = false;
  expect(await requestAction()).toMatchObject({
    success: true,
    text: expect.stringContaining('End your turn'),
  });
  const reviewId = conversation.state.reviewId!;
  expect(conversation.getReview(reviewId)).toEqual({ id: reviewId, kind: 'action', ...request });
  await finish();
  expect(conversation.recordReviewResult(reviewId, outcome('denied'))).toBe(true);
  await conversation.deliverWaitingResult();
  await vi.waitFor(() => expect(SandboxTurn).toHaveBeenCalledTimes(2));
  expect(vi.mocked(SandboxTurn).mock.calls.at(-1)![2].input.text).toContain(
    'The instructor denied the student_labels_add_students action, so nothing was changed.',
  );
});

it('holds an auto-approved action for the next message when the turn stops while PrairieLearn runs it', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  const emit = vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const input = { uids: ['a@example.com'] };
  const { conversation, finish, nextTurn } = await dataConversation(async () => {
    conversation.recordReviewResult(conversation.state.reviewId!, {
      kind: 'action',
      action: 'student_labels_add_students',
      input,
      decision: 'approved',
      outcome: { status: 'succeeded', summary: 'Added 1 student to the label "Extra time".' },
      autoApproved: true,
    });
    void conversation['stopLive']();
    await finish();
    // The instructor's next message starts a turn before PrairieLearn answers this request.
    expect(conversation.state.reviewWaitsForMessage).toBe(true);
    await conversation.deliverWaitingResult();
    expect(SandboxTurn).toHaveBeenCalledOnce();
    await nextTurn();
    return Response.json({ approved: true });
  });

  await conversation['requestCourseAction']({ action: 'student_labels_add_students', input });
  expect(vi.mocked(SandboxTurn).mock.calls.at(-1)![2].input.text).toContain(
    'it ran: Added 1 student to the label "Extra time".',
  );
  // The card belongs to the stopped turn, so the next turn's stream doesn't get it.
  expect(emit.mock.calls.filter(([chunk]) => chunk.type === 'data-review')).toEqual([]);
});

it('tells the agent an action may have run when PrairieLearn does not answer', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { conversation } = await dataConversation(async () => {
    throw new Error('The operation timed out');
  });
  expect(
    await conversation['requestCourseAction']({ action: 'issues_report', input: {} }),
  ).toMatchObject({ success: true, text: expect.stringContaining('may already have run') });
  expect(conversation.state.reviewId).not.toBeNull();
});

it('acknowledges an action result re-sent with its input keys in another order', async () => {
  vi.spyOn(CodexAppServerClient.prototype, 'streaming', 'get').mockReturnValue(true);
  vi.spyOn(CodexAppServerClient.prototype, 'emit').mockImplementation(() => {});
  const { conversation } = await dataConversation(async () => Response.json({ approved: false }));
  const input = { course_instance_short_name: 'Sp15', uids: ['a@example.com'] };
  await conversation['requestCourseAction']({ action: 'student_labels_add_students', input });
  const reviewId = conversation.state.reviewId!;
  const result: ActionResult = {
    kind: 'action',
    action: 'student_labels_add_students',
    input,
    decision: 'approved',
    outcome: { status: 'succeeded', summary: 'Added 1 student to the label "Extra time".' },
  };
  expect(conversation.recordReviewResult(reviewId, result)).toBe(true);
  // PrairieLearn re-sends results from jsonb, which orders an input's keys differently.
  expect(
    conversation.recordReviewResult(reviewId, {
      ...result,
      input: { uids: input.uids, course_instance_short_name: 'Sp15' },
    }),
  ).toBe(true);
  expect(
    conversation.recordReviewResult(reviewId, {
      ...result,
      outcome: { status: 'succeeded', summary: 'Added 2 students to the label "Extra time".' },
    }),
  ).toBe(false);
});

it('saves a review result while limited and delivers it once Resume clears the limit', async () => {
  freezeTime();
  stubFetch({ usage: async () => decision() });
  const { saved } = fixture();
  saved.set('conversation', {
    ...(saved.get('conversation') as object),
    review: {
      id: 'review',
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
  expect(conversation.recordReviewResult('review', deniedResult)).toBe(true);
  // Delivery runs as a scheduled callback; while limited it starts no turn.
  await conversation.deliverWaitingResult();
  expect(SandboxTurn).not.toHaveBeenCalled();
  expect(conversation.state).toMatchObject({ status: 'blocked', reviewId: 'review' });
  expect(await conversation.resume()).toBe(false);
  vi.setSystemTime('2026-10-27T04:01:00Z');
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
  expect(conversation.recordReviewResult('review', deniedResult)).toBe(true);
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
    unreported: { inputTokens: 1, outputTokens: 16_000 },
  });
  // A restarted object schedules the unsent usage to be reported.
  const restored = fixture(state.saved).conversation;
  await restored.onStart();
  expect(restored.schedule).toHaveBeenCalledWith(0, 'flushUsage', undefined, { idempotent: true });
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
