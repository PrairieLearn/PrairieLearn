import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  env: {
    PL_SERVICE_TOKEN: 'pl-secret-token',
    PL_SERVICE_TOKEN_PREVIOUS: 'pl-old-token',
    OPENAI_API_KEY: 'sk-openai-secret',
    GITHUB_READ_TOKEN: 'ghp-github-secret',
  },
}));

const { sendTelemetry, serializePayload, toolCallInputs } = await import('./telemetry.js');

const state = {
  conversationId: 'conv-123',
  courseId: '42',
  userId: '99',
  model: 'gpt-6.1-terra',
  turnId: 'turn-1',
};

describe('telemetry', () => {
  it('redacts worker secrets and strictly bounds UTF-8 bytes without splitting surrogate pairs', () => {
    const serialized = serializePayload({
      auth: 'Bearer pl-secret-token',
      old: 'pl-old-token',
      openai: 'sk-openai-secret',
      github: 'ghp-github-secret',
    });
    expect(serialized).toBeDefined();
    expect(serialized).not.toContain('pl-secret-token');
    expect(serialized).not.toContain('pl-old-token');
    expect(serialized).not.toContain('sk-openai-secret');
    expect(serialized).not.toContain('ghp-github-secret');
    expect(serialized).toContain('[redacted]');

    const quoteHeavyWithEmoji = serializePayload({
      lines: Array.from({ length: 3000 }, (_, i) => `line "${i}" \\ path 😀`),
    });
    expect(quoteHeavyWithEmoji).toBeDefined();
    expect(Buffer.byteLength(quoteHeavyWithEmoji!, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(quoteHeavyWithEmoji!).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(quoteHeavyWithEmoji!)).toMatchObject({
      truncated: true,
      originalBytes: expect.any(Number),
    });
  });

  it('extracts all ToolCall variants into tool_call inputs', () => {
    const parts: UIMessage['parts'] = [
      {
        type: 'data-tool',
        id: 'tool:cmd-fail',
        data: {
          v: 1,
          kind: 'command',
          status: 'completed',
          command: 'python3 check.py',
          actions: [{ type: 'unknown' }],
          exitCode: 1,
          output: { text: 'SyntaxError', omitted: 0 },
        },
      },
      {
        type: 'data-tool',
        id: 'tool:cmd-interrupted',
        data: {
          v: 1,
          kind: 'command',
          status: 'interrupted',
          command: 'sleep 30',
          actions: [],
          exitCode: null,
          output: null,
        },
      },
      {
        type: 'data-tool',
        id: 'tool:edit',
        data: {
          v: 1,
          kind: 'fileChange',
          status: 'completed',
          changes: [
            {
              path: 'questions/q1/question.html',
              change: 'add',
              movePath: null,
              added: 12,
              removed: 0,
              diff: { text: '+<pl-question-panel>', omitted: 0 },
            },
          ],
          omittedChanges: 0,
        },
      },
      {
        type: 'data-tool',
        id: 'tool:dyn',
        data: {
          v: 1,
          kind: 'tool',
          status: 'failed',
          server: 'course_actions',
          tool: 'issues_close',
          arguments: { text: '{"issueId":"5"}', omitted: 0 },
          output: null,
          error: 'Forbidden',
        },
      },
      {
        type: 'data-tool',
        id: 'tool:compact',
        data: {
          v: 1,
          kind: 'compaction',
          status: 'completed',
        },
      },
    ];

    const extracted = toolCallInputs(parts);
    expect(extracted.map((e) => ({ name: e.name, ok: e.ok }))).toEqual([
      { name: 'commandExecution', ok: false },
      { name: 'commandExecution', ok: false },
      { name: 'fileChange', ok: true },
      { name: 'course_actions.issues_close', ok: false },
      { name: 'contextCompaction', ok: true },
    ]);
    expect(extracted[0].payload).toMatchObject({
      id: 'tool:cmd-fail',
      exitCode: 1,
    });
  });

  it('dispatches via waitUntil without blocking or propagating sink or serialization failures', async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };
    const inputs = [{ event_type: 'turn_started', ok: true }];

    sendTelemetry({}, ctx, state, inputs);
    expect(pending).toHaveLength(0);

    const gate = Promise.withResolvers<undefined>();
    let resolved = false;
    const slowSink = {
      send: vi.fn(async () => {
        await gate.promise;
        resolved = true;
      }),
    };
    sendTelemetry({ TELEMETRY: slowSink, SENTRY_ENVIRONMENT: 'staging' }, ctx, state, inputs);
    expect(resolved).toBe(false);
    gate.resolve(undefined);
    await Promise.all(pending);
    expect(resolved).toBe(true);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    sendTelemetry(
      {
        TELEMETRY: {
          send: vi.fn(() => {
            throw new Error('sync boom pl-secret-token');
          }),
        },
      },
      ctx,
      state,
      inputs,
    );
    sendTelemetry(
      {
        TELEMETRY: {
          send: vi.fn(async () => {
            throw new Error('async boom sk-openai-secret');
          }),
        },
      },
      ctx,
      state,
      inputs,
    );
    sendTelemetry({ TELEMETRY: slowSink }, ctx, state, [
      { event_type: 'turn_started', payload: { unserializable: 1n } },
    ]);
    await Promise.all(pending);
    expect(errorSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy.mock.calls[0][1]).not.toContain('pl-secret-token');
    expect(errorSpy.mock.calls[1][1]).not.toContain('sk-openai-secret');
    errorSpy.mockRestore();
  });
});
