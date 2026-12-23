import { expect, it, vi } from 'vitest';

import { QuestionPreviewSession } from './question-browser.js';

const { execute, close } = vi.hoisted(() => ({ execute: vi.fn(), close: vi.fn() }));
vi.mock('../monitoring.js', () => ({ logEvent: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ exports: { CourseAgentPreviewOutbound: () => ({}) } }));
vi.mock('agents/browser', () => ({
  Browser: class {
    close = close;
    session() {
      return { send: async () => ({ frameId: 'frame', result: { value: true } }), close: vi.fn() };
    }
  },
  DurableBrowserSessionStore: class {},
  browserRun: vi.fn(),
}));
vi.mock('agents/browser/ai-sdk', () => ({ browserTool: () => ({ execute }) }));
vi.mock('./local-preview.js', () => ({}));

function createSession() {
  return new QuestionPreviewSession(
    { BROWSER: { fetch: vi.fn(), closeSession: vi.fn() } } as unknown as Env,
    {} as DurableObjectStorage,
    { plUrl: 'https://pl.test', courseId: '1', conversationId: 'id', serviceToken: 'secret' },
    'turn',
  );
}

function preview() {
  return Response.json({
    qid: 'A',
    title: 'A',
    syncErrors: null,
    syncWarnings: null,
    diagnostics: [],
    previewPath: '/pl/course/1/course_agent/tools/preview/question/2/preview',
  });
}

it('expires after a minute of inactivity and requires an explicit reopen', async () => {
  vi.useFakeTimers();
  const session = createSession();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(preview())
    .mockResolvedValueOnce(preview());
  try {
    await session.open('A');
    execute.mockResolvedValue({
      status: 'completed',
      result: { type: 'browser_screenshot', mediaType: 'image/png', data: 'YWJj' },
    });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(45_000);
      expect((await session.execute('async () => 42')).success).toBe(true);
    }
    execute.mockResolvedValueOnce({
      status: 'error',
      error: 'No question found',
      notice: 'The browser was restarted.',
    });
    expect((await session.execute('async () => 42')).text).toContain('The browser was restarted.');
    vi.advanceTimersByTime(60_000);
    await expect(session.execute('async () => 42')).resolves.toMatchObject({
      success: false,
      text: 'Preview expired. Call preview_question again.',
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect((await session.open('A')).success).toBe(true);
    close.mockClear();
    await session.close();
    await expect(session.execute('async () => 42')).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    fetch.mockRestore();
    execute.mockReset();
    close.mockClear();
  }
});

it('returns native screenshots and invalidates the old page before resolving another question', async () => {
  const session = createSession();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(preview())
    .mockResolvedValueOnce(Response.json({ message: 'unknown question' }, { status: 404 }));
  try {
    expect((await session.open('A')).success).toBe(true);
    execute.mockResolvedValueOnce({
      status: 'completed',
      result: { type: 'browser_screenshot', mediaType: 'image/png', data: 'YWJj' },
    });
    expect((await session.execute('async () => 42')).imageUrl).toEqual(
      'data:image/png;base64,YWJj',
    );
    const replacement = session.open('B');
    const next = session.execute('async () => 123');
    await expect(replacement).rejects.toThrow('unknown question');
    expect((await next).success).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    await session.close();
  }
});
