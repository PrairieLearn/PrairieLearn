import { expect, it, vi } from 'vitest';

import { QuestionPreviewSession } from './question-browser.js';

const { execute, close } = vi.hoisted(() => ({ execute: vi.fn(), close: vi.fn() }));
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

it('returns native screenshots and invalidates the old page before resolving another question', async () => {
  const session = new QuestionPreviewSession(
    { BROWSER: { fetch: vi.fn(), closeSession: vi.fn() } } as unknown as Env,
    {} as DurableObjectStorage,
    { plUrl: 'https://pl.test', courseId: '1', conversationId: 'id', serviceToken: 'secret' },
    'turn',
  );
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({
        questionId: '2',
        qid: 'A',
        title: 'A',
        syncErrors: null,
        syncWarnings: null,
        diagnostics: [],
        previewPath: '/pl/course/1/course_agent/tools/preview/question/2/preview',
      }),
    )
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
