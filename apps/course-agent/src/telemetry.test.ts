import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { emptyUsage } from '@prairielearn/course-agent-types';

vi.mock('cloudflare:workers', () => ({
  env: {
    PL_SERVICE_TOKEN: 'pl-secret-token',
    PL_SERVICE_TOKEN_PREVIOUS: 'pl-old-token',
    OPENAI_API_KEY: 'sk-openai-secret',
    GITHUB_READ_TOKEN: 'ghp-github-secret',
  },
}));

const { sendTelemetry, serializePayload, toTelemetryEvents, toolCallInputs } =
  await import('./telemetry.js');

const state = {
  environment: 'staging',
  release: 'test-release',
  conversationId: 'conv-123',
  courseId: '42',
  userId: '99',
  model: 'gpt-6.1-terra',
  turnId: 'turn-1',
};

describe('telemetry', () => {
  it('redacts worker secrets and truncates payloads over 64 KiB', () => {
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

    const huge = serializePayload({ text: 'a'.repeat(100_000) });
    expect(huge).toBeDefined();
    expect(huge!.length).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(huge!)).toMatchObject({
      truncated: true,
      originalLength: expect.any(Number),
    });
  });

  it('projects conversation state and Usage onto Basin row columns', () => {
    const [row] = toTelemetryEvents(
      state,
      [
        {
          event_type: 'model_request',
          name: 'responses',
          ok: true,
          elapsed_ms: 420,
          usage: {
            ...emptyUsage(),
            inputTokens: 1200,
            cachedInputTokens: 800,
            outputTokens: 300,
            reasoningTokens: 100,
          },
          payload: { estimated: false },
        },
      ],
      '2026-12-11T12:00:00.000Z',
    );
    expect(row).toEqual({
      timestamp: '2026-12-11T12:00:00.000Z',
      environment: 'staging',
      release: 'test-release',
      conversation_id: 'conv-123',
      course_id: '42',
      user_id: '99',
      model: 'gpt-6.1-terra',
      turn_id: 'turn-1',
      event_type: 'model_request',
      name: 'responses',
      ok: true,
      elapsed_ms: 420,
      input_tokens: 1200,
      input_tokens_cache_read: 800,
      output_tokens: 300,
      output_tokens_reasoning: 100,
      payload_json: '{"estimated":false}',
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
      { name: 'fileChange', ok: true },
      { name: 'course_actions.issues_close', ok: false },
      { name: 'contextCompaction', ok: true },
    ]);
    expect(extracted[0].payload).toMatchObject({
      id: 'tool:cmd-fail',
      exitCode: 1,
    });
  });

  it('dispatches via waitUntil without blocking or propagating sink failures', async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };
    const inputs = [{ event_type: 'turn_started', ok: true }];

    sendTelemetry({}, ctx, state, inputs);
    expect(pending).toHaveLength(0);

    let resolved = false;
    const slowSink = {
      send: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              resolved = true;
              resolve();
            }, 25);
          }),
      ),
    };
    sendTelemetry({ TELEMETRY: slowSink, SENTRY_ENVIRONMENT: 'staging' }, ctx, state, inputs);
    expect(resolved).toBe(false);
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
    await Promise.all(pending);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0][1]).not.toContain('pl-secret-token');
    expect(errorSpy.mock.calls[1][1]).not.toContain('sk-openai-secret');
    errorSpy.mockRestore();
  });
});
