import type { UIMessageChunk } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import {
  type AgentFeedback,
  COURSE_ACTIONS_NAMESPACE,
  CodexAppServerClient,
  type CourseActionRequest,
  type CourseDataRequest,
  type CourseTools,
  type ToolReply,
} from './codex.js';
import type { CourseSandbox } from './sandbox.js';
import { SandboxTurn } from './turn.js';

/** `history` lists thread items newest first, as thread/items/list returns them. */
const unusedCourseTools: CourseTools = {
  listCourseDatasets: async (): Promise<ToolReply> => ({
    success: false,
    text: 'Not used in this test',
  }),
  getCourseData: async (_request: CourseDataRequest): Promise<ToolReply> => ({
    success: false,
    text: 'Not used in this test',
  }),
  migrateAssessmentAllowAccess: async (): Promise<ToolReply> => ({
    success: false,
    text: 'Not used in this test',
  }),
  listCourseActions: async (): Promise<ToolReply> => ({
    success: false,
    text: 'Not used in this test',
  }),
  requestCourseAction: async (_request: CourseActionRequest): Promise<ToolReply> => ({
    success: false,
    text: 'Not used in this test',
  }),
};

function runner({
  loseAcceptance = false,
  history = [] as unknown[],
  courseTools,
  refuseSteer = false,
}: {
  loseAcceptance?: boolean;
  history?: unknown[];
  courseTools?: Partial<CourseTools>;
  refuseSteer?: boolean;
} = {}) {
  const commands: { id: number; method: string; params: unknown; result?: unknown }[] = [];
  const emit = (frame: unknown) =>
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  let closed = false;
  const socket = Object.assign(new EventTarget(), {
    accept() {},
    close() {
      if (closed) return;
      closed = true;
      socket.dispatchEvent(new Event('close'));
    },
    send(text: string) {
      const frame = JSON.parse(text) as { id: number; method: string; params: unknown };
      commands.push(frame);
      if (frame.method === 'initialize') emit({ id: frame.id, result: {} });
      if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
        emit({ id: frame.id, result: { thread: { id: 'thread' } } });
      }
      if (frame.method === 'thread/items/list') {
        emit({
          id: frame.id,
          result: {
            data: history.map((item) => ({ turnId: 'earlier', item })),
            nextCursor: null,
          },
        });
      }
      if (frame.method === 'turn/start' && !loseAcceptance) {
        emit({ id: frame.id, result: { turn: { id: 'turn' } } });
      }
      if (frame.method === 'turn/steer') {
        emit(
          refuseSteer
            ? { id: frame.id, error: { code: -32600, message: 'no active turn to steer' } }
            : { id: frame.id, result: { turnId: 'turn' } },
        );
      }
      if (frame.method === 'turn/interrupt') {
        emit({ id: frame.id, result: {} });
        emit({
          method: 'turn/completed',
          params: { threadId: 'thread', turn: { id: 'turn', status: 'interrupted', error: null } },
        });
      }
    },
  });
  const sandbox = {
    fetch: vi.fn(async () => ({ status: 101, webSocket: socket })),
    stopProcesses: vi.fn(async () => {}),
  } as unknown as DurableObjectStub<CourseSandbox>;
  const feedback: AgentFeedback[] = [];
  const native = new CodexAppServerClient(
    sandbox,
    { ...unusedCourseTools, ...courseTools },
    async (target) => {
      if (target.page !== 'assessment.settings') throw new Error(`No page named "${target.page}".`);
      const { assessment } = target.params;
      if (assessment !== 'hw1') throw new Error(`No assessment named "${assessment}".`);
      return {
        url: '/pl/course_instance/1/instructor/assessment/2/settings',
        label: 'Settings',
        subtitle: 'Assessment · Fa25 / hw1',
      };
    },
    (report) => `feedback-${feedback.push(report)}`,
  );
  return { sandbox, native, commands, emit, feedback, disconnect: () => socket.close() };
}

const thread = {
  model: 'test',
  instructions: 'Edit course',
  threadId: null,
  pages: [
    {
      key: 'assessment.settings',
      label: 'Settings',
      params: [
        { name: 'courseInstance', description: 'Course instance directory.', required: true },
        { name: 'assessment', description: 'Assessment directory.', required: true },
      ],
    },
  ],
};

function options(onAccepted: () => void, threadId: string | null = null) {
  return {
    messageId: crypto.randomUUID(),
    input: { tag: 'message:prompt', text: 'Edit my question' },
    startup: false,
    prepare: async () => {},
    thread: { ...thread, threadId },
    onThread: () => {},
    onReady: () => {},
    onAccepted,
    log: () => {},
  };
}

describe('course agent turns', () => {
  it('submits a tagged result once, even if an earlier acknowledgment was lost', async () => {
    const delivery = { tag: 'review:1', once: true, text: 'The review finished.' };
    const delivered = runner({
      history: [
        { type: 'agentMessage', id: 'reply', text: 'Thanks.' },
        { type: 'userMessage', id: 'result', clientId: 'review:1', content: [] },
      ],
    });
    delivered.native.beginTurn('assistant');
    await delivered.native.connect();
    await delivered.native.thread({ ...thread, threadId: 'thread' });
    const accepted = vi.fn();
    await delivered.native.run(delivery, accepted);
    await delivered.native.finished;
    expect(accepted).toHaveBeenCalledWith(null);
    expect(delivered.commands.filter((command) => command.method === 'turn/start')).toEqual([]);
    delivered.native.closeStream();
    delivered.disconnect();

    // The same text with an earlier result on the thread is a new delivery.
    const pending = runner({
      history: [{ type: 'userMessage', id: 'prompt', clientId: 'review:0', content: [] }],
    });
    pending.native.beginTurn('assistant');
    await pending.native.connect();
    await pending.native.thread({ ...thread, threadId: 'thread' });
    await pending.native.run(delivery, () => {});
    expect(pending.commands.filter((command) => command.method === 'turn/start')).toEqual([
      {
        id: expect.any(Number),
        method: 'turn/start',
        params: {
          threadId: 'thread',
          clientUserMessageId: 'review:1',
          input: [{ type: 'text', text: 'The review finished.', text_elements: [] }],
        },
      },
    ]);
    pending.native.closeStream();
    pending.disconnect();

    // Codex rejects history reads on a thread without user messages, which a new one never has.
    const fresh = runner({ history: [{ type: 'userMessage', id: 'x', clientId: 'review:1' }] });
    fresh.native.beginTurn('assistant');
    await fresh.native.connect();
    await fresh.native.thread(thread);
    await fresh.native.run(delivery, () => {});
    expect(fresh.commands.map((command) => command.method)).not.toContain('thread/items/list');
    expect(fresh.commands.map((command) => command.method)).toContain('turn/start');
    fresh.native.closeStream();
    fresh.disconnect();
  });

  it('resubmits a regenerated prompt and adds catch-up text to the same input', async () => {
    const { native, commands, disconnect } = runner({
      history: [{ type: 'userMessage', id: 'prompt', clientId: 'message:1', content: [] }],
    });
    native.beginTurn('assistant');
    await native.connect();
    await native.thread({ ...thread, threadId: 'thread' });
    const catchUp = vi.fn(() => 'Earlier conversation');
    await native.run({ tag: 'message:1', text: 'Edit again', catchUp }, () => {});
    expect(catchUp).toHaveBeenCalledWith('message:1');
    expect(commands.find((command) => command.method === 'turn/start')?.params).toMatchObject({
      clientUserMessageId: 'message:1',
      input: [
        { type: 'text', text: 'Earlier conversation' },
        { type: 'text', text: 'Edit again' },
      ],
    });
    native.closeStream();
    disconnect();
  });

  it('sends the page as untrusted context and keeps the message text verbatim', async () => {
    const { native, commands, disconnect } = runner();
    native.beginTurn('assistant');
    await native.connect();
    await native.thread({ ...thread, threadId: 'thread' });
    await native.run({ tag: 'message:1', text: 'Fix this', page: 'On "algebra/add".' }, () => {});
    expect(commands.find((command) => command.method === 'turn/start')?.params).toMatchObject({
      input: [{ type: 'text', text: 'Fix this' }],
      additionalContext: { prairielearn_page: { kind: 'untrusted', value: 'On "algebra/add".' } },
    });
    native.closeStream();
    disconnect();
  });

  it('shows a steered message once the agent reads it, not when Codex acknowledges it', async () => {
    const start = async (refuseSteer: boolean) => {
      const state = runner({ refuseSteer });
      const stream = state.native.beginTurn('assistant');
      await state.native.connect();
      await state.native.thread({ ...thread, threadId: 'thread' });
      await state.native.run({ tag: 'message:1', text: 'Edit my question' }, () => {});
      const delivered = (clientId: string) =>
        state.emit({
          method: 'item/completed',
          params: {
            threadId: 'thread',
            turnId: 'turn',
            item: { id: clientId, type: 'userMessage', clientId },
          },
        });
      const steerParts = async () => {
        // The connection dispatches notifications on a later task.
        await new Promise((resolve) => setTimeout(resolve));
        state.native.closeStream();
        const chunks: UIMessageChunk[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        state.disconnect();
        return chunks.filter((chunk) => chunk.type === 'data-steer');
      };
      return { ...state, delivered, steerParts };
    };
    const message = { tag: 'steer:1', text: 'Use SI units', page: 'On "algebra/add".' };
    const marker: UIMessageChunk = {
      type: 'data-steer',
      id: 'steer:1',
      data: { id: '1', text: 'Use SI units' },
    };

    const running = await start(false);
    await running.native.steer(message, marker);
    expect(running.commands.find((command) => command.method === 'turn/steer')?.params).toEqual({
      threadId: 'thread',
      expectedTurnId: 'turn',
      clientUserMessageId: 'steer:1',
      input: [{ type: 'text', text: 'Use SI units', text_elements: [] }],
      additionalContext: { prairielearn_page: { kind: 'untrusted', value: 'On "algebra/add".' } },
    });
    // Acknowledged but never read, as when the turn stops first.
    await running.native.steer(
      { tag: 'steer:2', text: 'And add a figure' },
      { ...marker, id: 'steer:2' },
    );
    running.delivered('message:1');
    running.delivered('steer:1');
    expect(await running.steerParts()).toEqual([marker]);

    // Codex refuses a message once the turn has ended, and chat never shows it.
    const ended = await start(true);
    await expect(ended.native.steer(message, marker)).rejects.toThrow('no active turn to steer');
    ended.delivered('steer:1');
    expect(await ended.steerParts()).toEqual([]);
  });

  it('reuses the native session for follow-ups and stops processes only on explicit Stop', async () => {
    const { sandbox, native, commands, emit } = runner();
    for (const threadId of [null, 'thread']) {
      const accepted = Promise.withResolvers<undefined>();
      const turn = new SandboxTurn(
        sandbox,
        native,
        options(() => accepted.resolve(undefined), threadId),
      );
      await accepted.promise;
      emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          itemId: 'answer',
          delta: 'Updated your question.',
        },
      });
      emit({
        method: 'turn/completed',
        params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
      });
      expect(await turn.finished).toEqual({ phase: 'execution', stopped: false });
      const chunks: UIMessageChunk[] = [];
      for await (const chunk of turn.stream) chunks.push(chunk);
      expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
        { type: 'text-delta', id: 'text:answer', delta: 'Updated your question.' },
      ]);
    }
    expect(sandbox.fetch).toHaveBeenCalledTimes(1);
    expect(commands.filter((command) => command.method === 'initialize')).toHaveLength(1);
    expect(sandbox.stopProcesses).not.toHaveBeenCalled();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined), 'thread'),
    );
    await accepted.promise;
    await turn.stop();
    expect(sandbox.stopProcesses).toHaveBeenCalledTimes(1);
    expect(await turn.finished).toEqual({ phase: 'execution', stopped: true });
  });

  it('streams tool calls as parts replaced on completion, leaving reviews to the review card', async () => {
    const { sandbox, native, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    const command = {
      type: 'commandExecution',
      id: 'ls',
      command: 'ls questions',
      commandActions: [{ type: 'listFiles', command: 'ls questions', path: 'questions' }],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    };
    const review = {
      type: 'dynamicToolCall',
      id: 'review',
      namespace: null,
      tool: 'request_changes',
      arguments: {},
      contentItems: null,
      success: null,
      durationMs: null,
    };
    const item = (method: string, item: unknown) =>
      emit({ method, params: { threadId: 'thread', turnId: 'turn', item } });
    item('item/started', { ...command, status: 'inProgress' });
    item('item/completed', {
      ...command,
      status: 'completed',
      aggregatedOutput: 'q1\n',
      exitCode: 0,
    });
    item('item/started', { ...review, status: 'inProgress' });
    item('item/completed', { ...review, status: 'completed', success: true });
    item('item/completed', {
      ...review,
      id: 'empty-review',
      status: 'completed',
      success: false,
      contentItems: [{ type: 'inputText', text: 'There are no course changes to review.' }],
    });
    // A call the turn ends without reporting must not look like it is still running.
    item('item/started', { ...command, id: 'stuck', status: 'inProgress' });
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of turn.stream) chunks.push(chunk);
    expect(chunks.filter((chunk) => chunk.type === 'data-tool')).toMatchObject([
      { id: 'tool:ls', data: { kind: 'command', status: 'running', output: null } },
      { id: 'tool:ls', data: { kind: 'command', status: 'completed', output: { text: 'q1\n' } } },
      {
        id: 'tool:empty-review',
        data: {
          kind: 'tool',
          tool: 'request_changes',
          status: 'failed',
          output: { text: 'There are no course changes to review.' },
        },
      },
      { id: 'tool:stuck', data: { status: 'running' } },
      { id: 'tool:stuck', data: { status: 'interrupted' } },
    ]);
  });

  it("shows Codex's plan as a part replaced in place and clears it when the turn ends", async () => {
    const { sandbox, native, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    const ids = { threadId: 'thread', turnId: 'turn' };
    const update = (plan: { step: string; status: string }[]) =>
      emit({ method: 'turn/plan/updated', params: { ...ids, explanation: null, plan } });
    update([
      { step: 'Read the question', status: 'inProgress' },
      { step: 'Run the tests', status: 'pending' },
    ]);
    update([
      { step: 'Read the question', status: 'completed' },
      { step: 'Run the tests', status: 'inProgress' },
      { step: 'Report back', status: 'blocked' },
    ]);
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of turn.stream) chunks.push(chunk);
    const plan = {
      v: 1,
      steps: [
        { text: 'Read the question', status: 'completed' },
        { text: 'Run the tests', status: 'inProgress' },
        { text: 'Report back', status: 'pending' },
      ],
    };
    expect(chunks.filter((chunk) => chunk.type === 'data-plan')).toEqual([
      {
        type: 'data-plan',
        id: 'plan:turn',
        data: {
          v: 1,
          steps: [
            { text: 'Read the question', status: 'inProgress' },
            { text: 'Run the tests', status: 'pending' },
          ],
        },
      },
      { type: 'data-plan', id: 'plan:turn', data: plan },
      { type: 'data-plan', id: 'plan:turn', data: { v: 1, steps: [] } },
    ]);
  });

  it('clears a cancelled turn’s plan when the next turn starts', async () => {
    const { sandbox, native, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    emit({
      method: 'turn/plan/updated',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        explanation: null,
        plan: [{ step: 'Read the question', status: 'inProgress' }],
      },
    });
    await turn.stream.cancel();
    emit({
      method: 'turn/plan/updated',
      params: { threadId: 'thread', turnId: 'turn', explanation: null, plan: [] },
    });
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const reader = native.beginTurn(crypto.randomUUID()).getReader();
    await reader.read();
    expect((await reader.read()).value).toEqual({
      type: 'data-plan',
      id: 'plan:turn',
      data: { v: 1, steps: [] },
    });
  });

  it('offers the course data tools to new threads and returns their replies to the model', async () => {
    const courseTools = {
      listCourseDatasets: vi.fn(async () => ({ success: true, text: 'Course datasets' })),
      getCourseData: vi.fn(async ({ dataset }: CourseDataRequest) => {
        if (dataset === 'missing') throw new Error('404: Unknown dataset "missing"');
        return { success: true, text: `Wrote rows for ${dataset}` };
      }),
      migrateAssessmentAllowAccess: vi.fn(async () => ({ success: true, text: 'Migrated' })),
    };
    const { native, commands, emit } = runner({ courseTools });
    await native.connect();
    await native.thread(thread);
    expect(commands.find((command) => command.method === 'thread/start')?.params).toMatchObject({
      dynamicTools: [
        { name: 'list_course_datasets' },
        { name: 'get_course_data' },
        { name: 'migrate_assessment_allow_access' },
        { name: 'offer_page' },
        { name: 'offer_reload' },
        { name: 'report_feedback' },
      ],
    });
    const call = (id: number, tool: string, args: unknown) =>
      emit({
        id,
        method: 'item/tool/call',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          callId: `call-${id}`,
          namespace: null,
          tool,
          arguments: args,
        },
      });
    call(10, 'list_course_datasets', {});
    call(11, 'get_course_data', {
      dataset: 'submissions',
      filters: [{ column: 'score', op: 'lt', value: 0.5 }],
      select: ['id'],
    });
    call(12, 'get_course_data', { dataset: 'missing', select: ['id'] });
    call(13, 'get_course_data', { filters: [] });
    const replies = () => commands.filter((command) => 'result' in command);
    await vi.waitFor(() => expect(replies()).toHaveLength(4));
    expect(courseTools.listCourseDatasets).toHaveBeenCalledOnce();
    expect(courseTools.getCourseData).toHaveBeenCalledWith({
      dataset: 'submissions',
      filters: [{ column: 'score', op: 'lt', value: 0.5 }],
      select: ['id'],
    });
    const byId = Object.fromEntries(replies().map((reply) => [reply.id, reply.result]));
    expect(byId[10]).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Course datasets' }],
    });
    expect(byId[11]).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Wrote rows for submissions' }],
    });
    expect(byId[12]).toEqual({
      success: false,
      contentItems: [{ type: 'inputText', text: '404: Unknown dataset "missing"' }],
    });
    expect(byId[13]).toMatchObject({ success: false });
    expect(courseTools.getCourseData).toHaveBeenCalledTimes(2);
  });

  it('registers each course action as a deferred tool in course_actions and hides successful calls', async () => {
    const requestCourseAction = vi.fn(async ({ action }: CourseActionRequest) => ({
      success: action !== 'issues_reopen',
      text: action === 'issues_reopen' ? 'Refused' : 'Asked instructor',
    }));
    const listCourseActions = vi.fn(async () => ({ success: true, text: 'Legacy catalog' }));
    const { sandbox, native, commands, emit } = runner({
      courseTools: { requestCourseAction, listCourseActions },
    });
    const loadActions = vi.fn(async () => ({
      status: 'loaded' as const,
      actions: {
        issues_close: {
          description: 'Close open issues.',
          input: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: { issue_ids: { type: 'array', items: { type: 'string' } } },
            required: ['issue_ids'],
            additionalProperties: false,
          },
        },
        issues_reopen: {
          description: 'Reopen closed issues.',
          input: { type: 'object', properties: { issue_ids: { type: 'array' } } },
        },
      },
    }));

    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(sandbox, native, {
      ...options(() => accepted.resolve(undefined)),
      loadActions,
    });
    await accepted.promise;

    expect(loadActions).toHaveBeenCalledOnce();
    expect(commands.find((command) => command.method === 'thread/start')?.params).toMatchObject({
      dynamicTools: expect.arrayContaining([
        {
          type: 'namespace',
          name: COURSE_ACTIONS_NAMESPACE,
          description: expect.any(String),
          tools: [
            {
              type: 'function',
              name: 'issues_close',
              description: 'Close open issues.',
              inputSchema: {
                type: 'object',
                properties: { issue_ids: { type: 'array', items: { type: 'string' } } },
                required: ['issue_ids'],
                additionalProperties: false,
              },
              deferLoading: true,
            },
            {
              type: 'function',
              name: 'issues_reopen',
              description: 'Reopen closed issues.',
              inputSchema: { type: 'object', properties: { issue_ids: { type: 'array' } } },
              deferLoading: true,
            },
          ],
        },
      ]),
    });

    const call = (id: number, namespace: string | null, tool: string, args: unknown) =>
      emit({
        id,
        method: 'item/tool/call',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          callId: `call-${id}`,
          namespace,
          tool,
          arguments: args,
        },
      });
    call(20, COURSE_ACTIONS_NAMESPACE, 'issues_close', { issue_ids: ['12'] });
    call(21, COURSE_ACTIONS_NAMESPACE, 'issues_close', 'not-an-object');
    // Legacy calls from resumed pre-namespace threads remain handled.
    call(22, null, 'list_course_actions', {});
    call(23, null, 'request_course_action', {
      action: 'issues_close',
      input: { issue_ids: ['13'] },
    });
    const replies = () => commands.filter((command) => 'result' in command);
    await vi.waitFor(() => expect(replies()).toHaveLength(4));
    const byId = Object.fromEntries(replies().map((reply) => [reply.id, reply.result]));
    expect(byId[20]).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Asked instructor' }],
    });
    expect(byId[21]).toMatchObject({ success: false });
    expect(byId[22]).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Legacy catalog' }],
    });
    expect(byId[23]).toEqual({
      success: true,
      contentItems: [{ type: 'inputText', text: 'Asked instructor' }],
    });
    expect(requestCourseAction).toHaveBeenNthCalledWith(1, {
      action: 'issues_close',
      input: { issue_ids: ['12'] },
    });
    expect(requestCourseAction).toHaveBeenNthCalledWith(2, {
      action: 'issues_close',
      input: { issue_ids: ['13'] },
    });

    // Successful course_actions calls are represented by their review card; failed ones show up.
    for (const [id, success, tool] of [
      ['ok', true, 'issues_close'],
      ['fail', false, 'issues_reopen'],
    ] as const) {
      emit({
        method: 'item/started',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            type: 'dynamicToolCall',
            id,
            namespace: COURSE_ACTIONS_NAMESPACE,
            tool,
            status: 'inProgress',
            arguments: { issue_ids: ['12'] },
            contentItems: null,
            success: null,
          },
        },
      });
      emit({
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            type: 'dynamicToolCall',
            id,
            namespace: COURSE_ACTIONS_NAMESPACE,
            tool,
            status: 'completed',
            arguments: { issue_ids: ['12'] },
            contentItems: [{ type: 'inputText', text: success ? 'Asked instructor' : 'Refused' }],
            success,
          },
        },
      });
    }
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const toolParts: UIMessageChunk[] = [];
    for await (const chunk of turn.stream) {
      if (chunk.type === 'data-tool') toolParts.push(chunk);
    }
    expect(toolParts).toEqual([
      {
        type: 'data-tool',
        id: 'tool:fail',
        data: {
          v: 1,
          kind: 'tool',
          status: 'failed',
          server: COURSE_ACTIONS_NAMESPACE,
          tool: 'issues_reopen',
          arguments: { text: JSON.stringify({ issue_ids: ['12'] }, null, 2), omitted: 0 },
          output: { text: 'Refused', omitted: 0 },
          error: null,
        },
      },
    ]);

    // Resumed threads keep their saved dynamic tools and do not reload the action catalog.
    const resumedAccepted = Promise.withResolvers<undefined>();
    const resumedTurn = new SandboxTurn(sandbox, native, {
      ...options(() => resumedAccepted.resolve(undefined), 'thread'),
      loadActions,
    });
    await resumedAccepted.promise;
    expect(loadActions).toHaveBeenCalledOnce();
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await resumedTurn.finished;
  });

  it('falls back to legacy action tools when catalog loading fails transiently', async () => {
    const { native, commands } = runner();
    await native.connect();
    await native.thread({ ...thread, actions: { status: 'failed' } });
    expect(commands.find((command) => command.method === 'thread/start')?.params).toMatchObject({
      dynamicTools: [
        { name: 'list_course_datasets' },
        { name: 'get_course_data' },
        { name: 'migrate_assessment_allow_access' },
        { name: 'list_course_actions' },
        { name: 'request_course_action' },
        { name: 'offer_page' },
        { name: 'offer_reload' },
        { name: 'report_feedback' },
      ],
    });
  });

  it('passes on feedback the agent reports, turning away placeholders', async () => {
    const { native, commands, emit, feedback } = runner();
    await native.connect();
    await native.thread(thread);
    expect(commands.find((command) => command.method === 'thread/start')?.params).toMatchObject({
      dynamicTools: expect.arrayContaining([
        expect.objectContaining({
          name: 'report_feedback',
          inputSchema: expect.objectContaining({
            required: ['task', 'kind', 'impact', 'description'],
          }),
        }),
      ]),
    });
    const call = (id: number, args: unknown) =>
      emit({
        id,
        method: 'item/tool/call',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          callId: `call-${id}`,
          namespace: null,
          tool: 'report_feedback',
          arguments: args,
        },
      });
    const report = {
      task: 'Add a figure to a question',
      kind: 'missing',
      impact: 'worked_around',
      description: 'No image tool was available, so the figure was drawn with pl-drawing instead.',
    };
    call(10, { ...report, description: 'N/A' });
    call(11, report);
    const replies = () => commands.filter((command) => 'result' in command);
    await vi.waitFor(() => expect(replies()).toHaveLength(2));
    const byId = Object.fromEntries(replies().map((reply) => [reply.id, reply.result]));
    expect(byId[10]).toMatchObject({
      success: false,
      contentItems: [{ text: expect.stringContaining('skip this tool') }],
    });
    expect(byId[11]).toMatchObject({
      success: true,
      contentItems: [{ text: expect.stringContaining('feedback-1') }],
    });
    expect(feedback).toEqual([report]);
  });

  it('shows input the agent requests as an input request part', async () => {
    const { sandbox, native, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    const prompts = [
      { title: 'How should students enter the sum?', options: ['One fraction', 'Two fields'] },
      { title: 'Anything else?', options: null },
    ];
    emit({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: {
          type: 'agentMessage',
          id: 'ask',
          text: 'How should students enter the sum?',
          phase: 'final_answer',
          memoryCitation: null,
          delivery: 'async',
          questions: prompts,
        },
      },
    });
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of turn.stream) chunks.push(chunk);
    expect(chunks.filter((chunk) => chunk.type.startsWith('data-'))).toEqual([
      {
        type: 'data-input-request',
        id: 'input-request:ask',
        data: { v: 1, itemId: 'ask', prompts },
      },
    ]);
  });

  it('opens catalog pages at the URL PrairieLearn resolves, reporting failures to the agent', async () => {
    const { sandbox, native, commands, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    const call = async (id: string, args: unknown, tool = 'offer_page') => {
      emit({
        id,
        method: 'item/tool/call',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          callId: id,
          namespace: null,
          tool,
          arguments: args,
        },
      });
      return await vi.waitFor(() => {
        const frame = commands.find((command) => String(command.id) === id);
        if (!frame) throw new Error('No reply yet');
        return (frame as unknown as { result: { success: boolean } }).result;
      });
    };
    const params = { courseInstance: 'Fa25', assessment: 'hw1' };
    const page = 'assessment.settings';
    // Models send empty or null values for params a page does not take.
    expect(await call('open', { page, params: { ...params, question: '' } })).toMatchObject({
      success: true,
    });
    expect(await call('unknown', { page: 'assessment.nope' })).toMatchObject({ success: false });
    expect(await call('wrong', { page, params: { ...params, assessment: 'hw99' } })).toMatchObject({
      success: false,
      contentItems: [{ text: 'No assessment named "hw99".' }],
    });
    const start = commands.find((command) => command.method === 'thread/start');
    expect(start).toMatchObject({
      params: {
        dynamicTools: [
          { name: 'list_course_datasets' },
          { name: 'get_course_data' },
          { name: 'migrate_assessment_allow_access' },
          {
            name: 'offer_page',
            inputSchema: {
              properties: {
                page: { enum: ['assessment.settings'] },
                params: { properties: { courseInstance: {}, assessment: {} } },
              },
            },
          },
          { name: 'offer_reload' },
          { name: 'report_feedback' },
        ],
      },
    });
    expect(await call('reload', {}, 'offer_reload')).toMatchObject({ success: true });
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const chunks: UIMessageChunk[] = [];
    for await (const chunk of turn.stream) chunks.push(chunk);
    expect(chunks.filter((chunk) => chunk.type === 'data-navigation')).toEqual([
      {
        type: 'data-navigation',
        id: 'navigation:open',
        data: {
          url: '/pl/course_instance/1/instructor/assessment/2/settings',
          label: 'Settings',
          subtitle: 'Assessment · Fa25 / hw1',
        },
      },
    ]);
    expect(chunks.filter((chunk) => chunk.type === 'data-reload')).toEqual([
      { type: 'data-reload', id: 'reload:reload', data: {} },
    ]);
  });

  it('keeps only labels for tool calls past the message budget', async () => {
    const { sandbox, native, emit } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    // About 4 KB of history each, so 100 calls exceed the 300,000-character budget.
    for (let i = 0; i < 100; i++) {
      emit({
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            type: 'commandExecution',
            id: `cmd${i}`,
            command: 'seq 1 5000',
            status: 'completed',
            commandActions: [{ type: 'unknown', command: 'seq 1 5000' }],
            aggregatedOutput: 'x'.repeat(10_000),
            exitCode: 0,
            durationMs: null,
          },
        },
      });
    }
    emit({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed', error: null } },
    });
    await turn.finished;
    const outputs: unknown[] = [];
    for await (const chunk of turn.stream) {
      if (chunk.type === 'data-tool') outputs.push((chunk.data as { output: unknown }).output);
    }
    expect(outputs[0]).toMatchObject({ omitted: 6_000 });
    expect(outputs.at(-1)).toEqual({ text: '', omitted: 10_000 });
  });

  it('never resubmits a prompt whose acceptance response was lost', async () => {
    const { native, commands, disconnect } = runner({ loseAcceptance: true });
    native.beginTurn('assistant');
    await native.connect();
    await native.thread(thread);
    const submission = native.run({ tag: 'message:edit', text: 'Edit' }, () => {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    disconnect();
    await expect(submission).rejects.toThrow();
    await expect(native.finished).rejects.toThrow('disconnected');
    expect(commands.filter((command) => command.method === 'turn/start')).toHaveLength(1);
  });

  it('does not submit after Stop during startup and waits for cleanup', async () => {
    const { sandbox, native, commands } = runner();
    const prepared = Promise.withResolvers<undefined>();
    const cleaning = Promise.withResolvers<undefined>();
    const cleaned = Promise.withResolvers<undefined>();
    sandbox.stopProcesses = async () => {
      cleaning.resolve(undefined);
      await cleaned.promise;
    };
    const turn = new SandboxTurn(sandbox, native, {
      ...options(() => {}),
      startup: true,
      prepare: () => prepared.promise,
    });
    let stopped = false;
    const stop = turn.stop().then(() => {
      stopped = true;
    });
    await turn.stream.cancel();
    prepared.resolve(undefined);
    await cleaning.promise;
    expect(commands).toEqual([]);
    expect(stopped).toBe(false);
    cleaned.resolve(undefined);
    await stop;
    expect(await turn.finished).toEqual({ phase: 'startup', stopped: true });
  });

  it('waits for the runner before cleaning up a failed clone and never starts a thread', async () => {
    const { sandbox, native, commands } = runner();
    const connecting = Promise.withResolvers<undefined>();
    const fetch = sandbox.fetch;
    sandbox.fetch = vi.fn(async (...args: Parameters<typeof fetch>) => {
      await connecting.promise;
      return fetch(...args);
    }) as typeof fetch;
    const events: string[] = [];
    sandbox.stopProcesses = vi.fn(async () => {
      events.push('cleanup');
    });
    const turn = new SandboxTurn(sandbox, native, {
      ...options(() => {}),
      startup: true,
      addCourseFiles: async () => {
        events.push('clone failed');
        throw new Error('Clone failed');
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    events.push('runner connected');
    connecting.resolve(undefined);
    expect(await turn.finished).toEqual({
      phase: 'startup',
      stopped: false,
      error: new Error('Clone failed'),
    });
    expect(events).toEqual(['clone failed', 'runner connected', 'cleanup']);
    expect(commands.some((command) => command.method.startsWith('thread/'))).toBe(false);
  });

  it('settles a failed Stop instead of waiting forever for native output', async () => {
    const { sandbox, native, disconnect } = runner();
    const accepted = Promise.withResolvers<undefined>();
    const turn = new SandboxTurn(
      sandbox,
      native,
      options(() => accepted.resolve(undefined)),
    );
    await accepted.promise;
    sandbox.stopProcesses = async () => {
      throw new Error('Could not stop processes');
    };
    disconnect();
    await expect(turn.stop()).rejects.toThrow('Could not stop processes');
    expect(await turn.finished).toMatchObject({
      stopped: true,
      error: new Error('Could not stop processes'),
    });
  });
});
