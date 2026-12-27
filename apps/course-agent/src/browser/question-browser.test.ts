import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { reportError } from '../monitoring.js';

import { QuestionPreviewSession } from './question-browser.js';

const browser = vi.hoisted(() => ({
  connect: vi.fn(),
  close: vi.fn(),
  runCode: vi.fn(),
  send: vi.fn(),
  closeSession: vi.fn(),
}));
vi.mock('../monitoring.js', () => ({ logEvent: vi.fn(), reportError: vi.fn() }));
vi.mock('cloudflare:workers', () => ({ exports: { CourseAgentPreviewOutbound: () => ({}) } }));
vi.mock('agents/browser', () => ({
  Browser: class {
    connect = browser.connect;
    close = browser.close;
    session() {
      return { send: browser.send, close: browser.closeSession };
    }
  },
  DurableBrowserSessionStore: class {},
  browserRun: vi.fn(),
}));
// Like the SDK's tool, connects before running the code and returns errors as results.
vi.mock('agents/browser/ai-sdk', () => ({
  browserTool: (options: { browser: { connect: () => Promise<unknown> } }) => ({
    execute: async () => {
      try {
        await options.browser.connect();
        return { status: 'completed', result: await browser.runCode() };
      } catch (error) {
        return { status: 'error', error: (error as Error).message };
      }
    },
    toModelOutput: ({ output }: { output: { result: unknown } }) => ({
      type: 'json',
      value: output.result,
    }),
  }),
}));
vi.mock('./local-preview.js', () => ({}));

const connection = { restarted: false, cdp: { disconnect: vi.fn() } };

function createSession() {
  return new QuestionPreviewSession(
    { BROWSER: { fetch: vi.fn(), closeSession: vi.fn() } } as unknown as Env,
    {} as DurableObjectStorage,
    { plUrl: 'https://pl.test', courseId: '1', conversationId: 'id', serviceToken: 'secret' },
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

beforeEach(() => {
  vi.resetAllMocks();
  browser.connect.mockResolvedValue(connection);
  browser.send.mockResolvedValue({ result: { value: null } });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => preview());
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('requires reopening once the SDK replaces an expired browser with a blank one', async () => {
  const session = createSession();
  expect((await session.open('A')).success).toBe(true);
  browser.close.mockClear();
  browser.connect.mockResolvedValueOnce({ ...connection, restarted: true });
  expect(await session.execute('async () => 42')).toEqual({
    success: false,
    text: 'Preview expired. Call preview_question again.',
  });
  expect(browser.runCode).not.toHaveBeenCalled();
  expect(browser.close).toHaveBeenCalledOnce();
  // The replacement is connected now, so the SDK no longer reports it as restarted.
  expect(await session.execute('async () => 42')).toEqual({
    success: false,
    text: 'No open question. Call preview_question first.',
  });
  expect((await session.open('A')).success).toBe(true);
  expect((await session.execute('async () => 42')).success).toBe(true);
});

it('returns screenshots and closes the old page before resolving another question', async () => {
  const session = createSession();
  await session.open('A');
  browser.runCode.mockResolvedValueOnce({
    type: 'browser_screenshot',
    mediaType: 'image/png',
    data: 'YWJj',
  });
  expect((await session.execute('async () => 42')).imageUrl).toEqual('data:image/png;base64,YWJj');
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ message: 'unknown question' }, { status: 404 }),
  );
  const replacement = session.open('B');
  const next = session.execute('async () => 123');
  await expect(replacement).rejects.toThrow('unknown question');
  expect((await next).success).toBe(false);
  expect(browser.runCode).toHaveBeenCalledOnce();
});

it('reports why a question did not open and tells the agent what the page said', async () => {
  const session = createSession();
  browser.send.mockResolvedValue({ result: { value: '500: Internal Server Error' } });
  const reply = await session.open('A');
  expect(reply.success).toBe(false);
  expect(reply.text).toContain('500: Internal Server Error');
  expect(reportError).toHaveBeenCalledExactlyOnceWith(
    new Error('PrairieLearn did not render the question.'),
  );
  expect(session.previewId).toBeUndefined();
});

it('identifies only the open preview, until it is replaced or the turn ends', async () => {
  const session = createSession();
  expect(session.previewId).toBeUndefined();
  await session.open('A');
  const first = session.previewId;
  expect(first).toBeDefined();
  vi.mocked(fetch).mockImplementationOnce(async () => {
    expect(session.previewId).toBeUndefined();
    return preview();
  });
  await session.open('B');
  expect(session.previewId).toBeDefined();
  expect(session.previewId).not.toBe(first);
  const closing = session.close();
  expect(session.previewId).toBeUndefined();
  await closing;
});

it('stops waiting for the question lookup and the page load when the turn ends', async () => {
  const lookup = createSession();
  vi.mocked(fetch).mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  );
  const resolving = lookup.open('A');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await Promise.all([expect(resolving).rejects.toThrow('Aborted'), lookup.close()]);

  const load = createSession();
  // Closing the CDP session rejects the commands it is waiting for.
  const disconnected = Promise.withResolvers<never>();
  browser.send.mockReturnValueOnce(disconnected.promise);
  browser.closeSession.mockImplementation(() => disconnected.reject(new Error('Disconnected')));
  const opening = load.open('A');
  await vi.waitFor(() => expect(browser.send).toHaveBeenCalledOnce());
  await load.close();
  expect((await opening).text).toContain('Disconnected');
  expect(reportError).not.toHaveBeenCalled();
});
