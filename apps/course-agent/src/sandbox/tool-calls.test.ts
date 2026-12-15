import { describe, expect, it } from 'vitest';

import { clip, toolCallFromItem } from './tool-calls.js';

describe('tool call history parts', () => {
  it('keeps browser snapshots out of chat history but retains preview failures', () => {
    const item = {
      type: 'dynamicToolCall',
      namespace: 'question_browser',
      tool: 'snapshot',
      status: 'completed',
      arguments: {},
      success: true,
      contentItems: [{ type: 'inputText', text: 'Question contents' }],
    };
    expect(toolCallFromItem('completed', item)).toMatchObject({
      tool: 'snapshot',
      output: null,
    });
    expect(
      toolCallFromItem('completed', {
        ...item,
        success: false,
        contentItems: [{ type: 'inputText', text: 'Session expired' }],
      }),
    ).toMatchObject({ status: 'failed', output: { text: 'Session expired' } });
  });

  it('keeps only the screenshot request in chat history', () => {
    const call = toolCallFromItem('completed', {
      type: 'dynamicToolCall',
      namespace: 'question_browser',
      tool: 'screenshot',
      status: 'completed',
      arguments: { viewport: 'all' },
      success: true,
      contentItems: [
        { type: 'inputText', text: 'compact (600 px)' },
        { type: 'inputImage', imageUrl: 'data:image/jpeg;base64,YWJj' },
      ],
    });
    expect(call).toEqual({
      v: 1,
      kind: 'tool',
      server: 'question_browser',
      tool: 'screenshot',
      status: 'completed',
      arguments: { text: JSON.stringify({ viewport: 'all' }, null, 2), omitted: 0 },
      output: null,
      error: null,
    });
  });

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

  it('keeps the duration of a sleep, which has no fields of its own to fall back on', () => {
    expect(
      toolCallFromItem('completed', { type: 'sleep', id: 's', durationMs: 3000 }),
    ).toMatchObject({ server: null, tool: 'sleep', arguments: { text: '3000' } });
  });

  it("keeps each web action's page and query apart, once each", () => {
    const web = (query: string, action: object) => {
      const call = toolCallFromItem('completed', {
        type: 'webSearch',
        id: 'w',
        query,
        action,
        results: null,
      });
      return call?.kind === 'tool' ? JSON.parse(call.arguments.text) : null;
    };
    const url = 'https://docs.prairielearn.com/elements/';
    expect(web(url, { type: 'openPage', url })).toEqual({ url });
    // A pattern that looks like an address, or has quotes of its own, stays the pattern.
    expect(
      web("'https://example.com'", {
        type: 'findInPage',
        url: null,
        pattern: 'https://example.com',
      }),
    ).toEqual({ query: 'https://example.com' });
    expect(web("''x''", { type: 'findInPage', url, pattern: "'x'" })).toEqual({
      url,
      query: "'x'",
    });
    expect(web('pl-number-input', { type: 'search', query: 'pl-number-input' })).toEqual({
      query: 'pl-number-input',
    });
    const long = 'q'.repeat(5_000);
    expect(web(long, { type: 'search', query: long }).query).toBe('q'.repeat(500));
  });

  it('shows context compaction as its own row', () => {
    expect(toolCallFromItem('started', { type: 'contextCompaction', id: 'c' })).toEqual({
      v: 1,
      kind: 'compaction',
      status: 'running',
    });
  });
});
