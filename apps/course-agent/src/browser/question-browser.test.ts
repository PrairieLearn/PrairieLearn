import { browserRun } from 'agents/browser';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { reportError } from '../monitoring.js';

import { QuestionBrowser } from './question-browser.js';

const sdk = vi.hoisted(() => ({
  close: vi.fn(),
  execute: vi.fn(),
  send: vi.fn(),
}));
vi.mock('../monitoring.js', () => ({ reportError: vi.fn() }));
vi.mock('agents/browser', () => ({
  Browser: class {
    close = sdk.close;
    session() {
      const lock = async ({ signal }: { signal: AbortSignal }) => signal.throwIfAborted();
      return { lock, send: sdk.send, close: async () => {} };
    }
  },
  DurableBrowserSessionStore: class {},
  browserRun: vi.fn(),
}));
vi.mock('agents/browser/ai-sdk', () => ({
  browserTool: () => ({
    execute: sdk.execute,
    toModelOutput: ({ output }: { output: unknown }) => ({ type: 'json', value: output }),
  }),
}));

const context = {
  plUrl: 'https://pl.test',
  courseId: '1',
  conversationId: 'id',
  serviceToken: 'secret',
};
const previewPrefix = '/pl/course/1/course_agent/tools/preview';

function createBrowser() {
  return new QuestionBrowser(
    { PL_SERVICE_URL: 'https://pl.test' } as unknown as Env,
    {} as DurableObjectStorage,
  );
}

/** Answers the browser's commands. `pageText` is what a page that isn't the question says. */
function stubPage(pageText: string | null) {
  sdk.send.mockImplementation(async ({ method }: { method: string }) => {
    if (method === 'Target.getTargets') {
      return { targetInfos: [{ targetId: 'old', type: 'page' }] };
    }
    if (method === 'Runtime.evaluate') return { result: { value: pageText } };
    return {};
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  stubPage(null);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      qid: 'A',
      title: 'A',
      syncErrors: null,
      syncWarnings: null,
      diagnostics: [],
      previewPath: `${previewPrefix}/question/2/preview`,
      previewCookie: { name: 'preview', value: 'signed', path: previewPrefix },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("opens the question Scout asked for, without the service token or an instructor's session", async () => {
  const reply = await createBrowser().open(context, 'A');
  expect(reply).toMatchObject({ success: true, text: expect.stringContaining('Question: A') });
  expect(vi.mocked(browserRun).mock.calls[0][1]).toMatchObject({
    guardrails: { allowedDomains: ['pl.test'] },
  });
  const url = `https://pl.test${previewPrefix}/question/2/preview`;
  const params = (method: string) =>
    sdk.send.mock.calls.filter(([command]) => command.method === method).map(([c]) => c.params);
  expect(params('Target.closeTarget')).toEqual([{ targetId: 'old' }]);
  expect(params('Network.setCookie')).toEqual([
    {
      name: 'preview',
      value: 'signed',
      path: previewPrefix,
      url,
      httpOnly: true,
      sameSite: 'Strict',
      secure: true,
    },
  ]);
  expect(params('Page.navigate')).toEqual([{ url }]);
  expect(JSON.stringify(sdk.send.mock.calls)).not.toContain(context.serviceToken);
});

it('tells Scout why a question did not open, but keeps course content out of error reports', async () => {
  stubPage('500: Internal Server Error');
  const reply = await createBrowser().open(context, 'A');
  expect(reply.success).toBe(false);
  expect(reply.text).toContain('500: Internal Server Error');
  expect(reportError).toHaveBeenCalledExactlyOnceWith(
    new Error('PrairieLearn did not render the question.'),
  );
});

it('shows Scout the screenshot it took, as an image', async () => {
  sdk.execute.mockResolvedValueOnce({
    status: 'completed',
    result: { type: 'browser_screenshot', mediaType: 'image/png', data: 'YWJj' },
  });
  expect((await createBrowser().run('async () => {}')).imageUrl).toBe('data:image/png;base64,YWJj');
});

it('tells Scout when it did not receive a screenshot, and how to get it', async () => {
  sdk.execute.mockResolvedValueOnce({
    status: 'completed',
    result: { width: 375, shot: '[base64 image/png data omitted: 66,000 chars]' },
  });
  const reply = await createBrowser().run('async () => {}');
  expect(reply.text).toContain('375');
  expect(reply.text).toContain('return nothing else with it');
});

it('stops a question that is still loading when staff press Stop, and opens it on the next message', async () => {
  const browser = createBrowser();
  vi.mocked(fetch).mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  );
  sdk.execute.mockImplementationOnce(
    (_input, { abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  );
  const opening = browser.open(context, 'A');
  const running = browser.run('async () => {}');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await Promise.all([
    expect(opening).rejects.toThrow('Aborted'),
    expect(running).rejects.toThrow('Aborted'),
    browser.close(),
  ]);
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(reportError).not.toHaveBeenCalled();

  // Nothing would close a browser that a late call started.
  await expect(browser.open(context, 'A')).rejects.toThrow('aborted');
  expect(sdk.send).not.toHaveBeenCalled();
  browser.startTurn();
  expect((await browser.open(context, 'A')).success).toBe(true);
});

it('closes a browser that was still starting when staff press Stop', async () => {
  const browser = createBrowser();
  const started = Promise.withResolvers<{ targetInfos: [] }>();
  sdk.send.mockReturnValueOnce(started.promise);
  const opening = browser.open(context, 'A');
  await vi.waitFor(() => expect(sdk.send).toHaveBeenCalledOnce());
  await browser.close();
  sdk.close.mockClear();

  started.resolve({ targetInfos: [] });
  expect((await opening).success).toBe(false);
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(sdk.send).toHaveBeenCalledOnce();
  expect(reportError).not.toHaveBeenCalled();
});
