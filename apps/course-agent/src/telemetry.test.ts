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

const {
  TELEMETRY_EVENT_COLUMNS,
  buildTelemetryEvents,
  extractToolCallEvents,
  sanitizeMessageForTelemetry,
  sendTelemetry,
  serializePayload,
} = await import('./telemetry.js');

const base = {
  timestamp: '2026-12-11T12:00:00.000Z',
  environment: 'staging',
  release: 'test-release',
  conversation_id: 'conv-123',
  course_id: '42',
  user_id: '99',
  model: 'gpt-6.1-terra',
  turn_id: 'turn-1',
};

describe('telemetry', () => {
  it('exposes all 17 Basin schema columns', () => {
    expect(TELEMETRY_EVENT_COLUMNS).toEqual([
      'timestamp',
      'environment',
      'release',
      'conversation_id',
      'course_id',
      'user_id',
      'model',
      'turn_id',
      'event_type',
      'name',
      'ok',
      'elapsed_ms',
      'input_tokens',
      'input_tokens_cache_read',
      'output_tokens',
      'output_tokens_reasoning',
      'payload_json',
    ]);
  });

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

  it('strips inline data URLs from file parts while keeping upload references and text', () => {
    const message: UIMessage = {
      id: 'm1',
      role: 'user',
      parts: [
        { type: 'text', text: 'Create a new question' },
        {
          type: 'file',
          mediaType: 'image/png',
          filename: 'diagram.png',
          url: 'data:image/png;base64,AAAA',
        },
        {
          type: 'file',
          mediaType: 'application/pdf',
          filename: 'syllabus.pdf',
          url: 'upload:file-1',
        },
      ],
    };

    expect(sanitizeMessageForTelemetry(message)).toEqual({
      id: 'm1',
      role: 'user',
      parts: [
        { type: 'text', text: 'Create a new question' },
        {
          type: 'file',
          mediaType: 'image/png',
          filename: 'diagram.png',
          url: '[data-url-omitted]',
        },
        {
          type: 'file',
          mediaType: 'application/pdf',
          filename: 'syllabus.pdf',
          url: 'upload:file-1',
        },
      ],
    });
  });

  it('extracts all ToolCall variants and skips baseline tool part IDs', () => {
    const parts: UIMessage['parts'] = [
      {
        type: 'data-tool',
        id: 'tool:old',
        data: {
          v: 1,
          kind: 'command',
          status: 'completed',
          command: 'ls',
          actions: [{ type: 'listFiles', path: null }],
          exitCode: 0,
          output: { text: 'questions\n', omitted: 0 },
        },
      },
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

    const extracted = extractToolCallEvents(parts, base, new Set(['tool:old']));
    expect(extracted).toHaveLength(4);
    expect(extracted.map((e) => ({ name: e.name, ok: e.ok }))).toEqual([
      { name: 'commandExecution', ok: false },
      { name: 'fileChange', ok: true },
      { name: 'course_actions.issues_close', ok: false },
      { name: 'contextCompaction', ok: true },
    ]);
    expect(JSON.parse(extracted[0].payload_json!)).toMatchObject({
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
    const events = buildTelemetryEvents(base, [{ event_type: 'turn_started', ok: true }]);

    // No-op when sink is absent.
    sendTelemetry(undefined, ctx, events);
    expect(pending).toHaveLength(0);

    // Slow sink returns immediately before resolving.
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
    sendTelemetry(slowSink, ctx, events);
    expect(resolved).toBe(false);
    await Promise.all(pending);
    expect(resolved).toBe(true);

    // Sync throw and async rejection are both swallowed cleanly.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwingSink = {
      send: vi.fn(() => {
        throw new Error('sync boom pl-secret-token');
      }),
    };
    const rejectingSink = {
      send: vi.fn(async () => {
        throw new Error('async boom sk-openai-secret');
      }),
    };
    sendTelemetry(throwingSink, ctx, events);
    sendTelemetry(rejectingSink, ctx, events);
    await Promise.all(pending);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0][1]).not.toContain('pl-secret-token');
    expect(errorSpy.mock.calls[1][1]).not.toContain('sk-openai-secret');
    errorSpy.mockRestore();
  });
});
