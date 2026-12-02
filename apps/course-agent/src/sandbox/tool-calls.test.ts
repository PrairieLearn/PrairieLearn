import { describe, expect, it } from 'vitest';

import { clip, toolCallFromItem } from './tool-calls.js';

describe('tool call history parts', () => {
  it('keeps the start and end of long output with a count of what was cut', () => {
    const text = `${'a'.repeat(5_000)}${'z'.repeat(5_000)}`;
    const clipped = clip(text, 4_000);
    expect(clipped.omitted).toBe(6_000);
    expect(clipped.text.startsWith('a'.repeat(1_000))).toBe(true);
    expect(clipped.text.endsWith('z'.repeat(3_000))).toBe(true);
    expect(clip('short', 4_000)).toEqual({ text: 'short', omitted: 0 });
    expect(clip('abcdef', 4, 4)).toEqual({ text: 'abcd', omitted: 2 });
  });

  it('turns whole-file additions into diffs and counts changed lines', () => {
    const call = toolCallFromItem('completed', {
      type: 'fileChange',
      id: 'patch',
      status: 'completed',
      changes: [
        {
          path: '/workspace/session/course/info.json',
          kind: { type: 'add' },
          diff: '{\n  "title": "Q"\n}\n',
        },
        {
          path: 'question.html',
          kind: { type: 'update', move_path: null },
          diff: '@@ -1 +1,2 @@\n-<p>Old</p>\n+<p>New</p>\n+<p>More</p>',
        },
      ],
    });
    expect(call).toMatchObject({
      kind: 'fileChange',
      changes: [
        {
          path: 'info.json',
          change: 'add',
          added: 3,
          removed: 0,
          diff: { text: '@@ -0,0 +1,3 @@\n+{\n+  "title": "Q"\n+}' },
        },
        { path: 'question.html', change: 'update', added: 2, removed: 1 },
      ],
      omittedChanges: 0,
    });
  });

  it('falls back to the item type for unfamiliar or changed items and skips messages', () => {
    expect(toolCallFromItem('started', { type: 'futureItem', id: 'f', path: 'a.png' })).toEqual({
      v: 1,
      kind: 'tool',
      status: 'running',
      server: null,
      tool: 'futureItem',
      arguments: { text: 'a.png', omitted: 0 },
      output: null,
      error: null,
    });
    // A known item whose shape changed in a later Codex release still renders, generically.
    expect(toolCallFromItem('completed', { type: 'mcpToolCall', id: 'x' })).toMatchObject({
      kind: 'tool',
      tool: 'mcpToolCall',
      status: 'completed',
    });
    expect(toolCallFromItem('completed', { type: 'agentMessage' })).toBeNull();
  });

  it('shows what Codex built-in tools did', () => {
    expect(
      toolCallFromItem('completed', { type: 'sleep', id: 's', durationMs: 3000 }),
    ).toMatchObject({ server: null, tool: 'sleep', arguments: { text: '3 seconds' } });
    expect(
      toolCallFromItem('completed', { type: 'sleep', id: 's', durationMs: 90_000 }),
    ).toMatchObject({ arguments: { text: '1.5 minutes' } });
    expect(
      toolCallFromItem('completed', {
        type: 'imageView',
        id: 'img',
        path: '/workspace/session/course/elements/plot.png',
      }),
    ).toMatchObject({ server: null, tool: 'view_image', arguments: { text: 'elements/plot.png' } });
  });

  it('shows sub-agents by name when they start, and what they replied', () => {
    const activity = (kind: string) =>
      toolCallFromItem('completed', {
        type: 'subAgentActivity',
        id: 'a',
        kind,
        agentThreadId: 't',
        agentPath: '/root/hello',
        model: null,
        reasoningEffort: null,
      });
    expect(activity('started')).toMatchObject({
      server: 'agents',
      tool: 'started',
      arguments: { text: 'hello' },
    });
    expect(activity('completed')).toBeNull();
    expect(
      toolCallFromItem('completed', {
        type: 'collabAgentToolCall',
        id: 'c',
        tool: 'wait',
        status: 'completed',
        senderThreadId: 's',
        receiverThreadIds: ['t'],
        prompt: null,
        model: null,
        reasoningEffort: null,
        agentsStates: { t: { status: 'completed', message: 'hello' } },
      }),
    ).toMatchObject({
      server: 'agents',
      tool: 'wait',
      arguments: { text: '' },
      output: { text: 'hello' },
    });
  });

  it('shows each web action once, by its own fields', () => {
    const web = (query: string, action: object) =>
      toolCallFromItem('completed', { type: 'webSearch', id: 'w', query, action, results: null });
    const url = 'https://docs.prairielearn.com/elements/';
    expect(web(url, { type: 'openPage', url })).toMatchObject({
      tool: 'openPage',
      arguments: { text: url },
    });
    expect(
      web("'pl-checkbox'", { type: 'findInPage', url: null, pattern: 'pl-checkbox' }),
    ).toMatchObject({
      tool: 'findInPage',
      arguments: { text: 'pl-checkbox' },
    });
    expect(web('pl-number-input', { type: 'search', query: 'pl-number-input' })).toMatchObject({
      tool: 'search',
      arguments: { text: 'pl-number-input' },
    });
  });

  it('shows context compaction as its own row', () => {
    expect(toolCallFromItem('started', { type: 'contextCompaction', id: 'c' })).toEqual({
      v: 1,
      kind: 'compaction',
      status: 'running',
    });
  });
});
