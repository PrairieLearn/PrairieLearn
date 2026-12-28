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
      return { lock: async () => {}, send: sdk.send, close: async () => {} };
    }
  },
  DurableBrowserSessionStore: class {},
  browserRun: vi.fn(),
}));
vi.mock('agents/browser/ai-sdk', () => ({
  browserTool: () => ({ execute: sdk.execute }),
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

it('opens a question in a new tab that holds only the preview cookie', async () => {
  expect((await createBrowser().open(context, 'A')).success).toBe(true);
  expect(vi.mocked(browserRun).mock.calls[0][1]).toMatchObject({
    guardrails: { allowedDomains: ['pl.test'] },
  });
  const url = `https://pl.test${previewPrefix}/question/2/preview`;
  expect(sdk.send.mock.calls.map(([{ method, params }]) => [method, params])).toEqual([
    ['Target.getTargets', undefined],
    ['Target.createTarget', { url: 'about:blank' }],
    ['Target.closeTarget', { targetId: 'old' }],
    [
      'Network.setCookie',
      {
        name: 'preview',
        value: 'signed',
        path: previewPrefix,
        url,
        httpOnly: true,
        sameSite: 'Strict',
        secure: true,
      },
    ],
    ['Page.navigate', { url }],
    ['Runtime.evaluate', expect.anything()],
  ]);
  expect(JSON.stringify(sdk.send.mock.calls)).not.toContain(context.serviceToken);
});

it('tells the agent what an error page said, but keeps it out of error reports', async () => {
  stubPage('500: Internal Server Error');
  const reply = await createBrowser().open(context, 'A');
  expect(reply.success).toBe(false);
  expect(reply.text).toContain('500: Internal Server Error');
  expect(reportError).toHaveBeenCalledExactlyOnceWith(
    new Error('PrairieLearn did not render the question.'),
  );
});

it('gives the agent a screenshot as an image', async () => {
  sdk.execute.mockResolvedValueOnce({
    status: 'completed',
    result: { type: 'browser_screenshot', mediaType: 'image/png', data: 'YWJj' },
  });
  expect((await createBrowser().run('async () => {}')).imageUrl).toBe('data:image/png;base64,YWJj');
});

it('ends calls still waiting when the turn ends, and works again in the next turn', async () => {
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
  expect((await browser.open(context, 'A')).success).toBe(true);
});
