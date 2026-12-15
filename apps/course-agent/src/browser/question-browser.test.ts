import { expect, it, vi } from 'vitest';

import { QuestionBrowser } from './question-browser.js';

const { launch, outbound } = vi.hoisted(() => ({
  launch: vi.fn(),
  outbound: vi.fn(() => ({ fetch: vi.fn() })),
}));
vi.mock('@cloudflare/playwright', () => ({ launch }));
vi.mock('cloudflare:workers', () => ({ exports: { CourseAgentPreviewOutbound: outbound } }));

it('launches only on preview, scopes requests to this turn, and replaces page state between questions', async () => {
  let width = 900;
  const screenshot = vi.fn(async () => Buffer.from(String(width)));
  const context = {
    close: vi.fn(),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    newPage: vi.fn(async () => ({
      context: () => context,
      isClosed: () => false,
      viewportSize: () => ({ width, height: 800 }),
      setViewportSize: (size: { width: number }) => {
        width = size.width;
      },
      screenshot,
      on: vi.fn(),
      goto: async () => ({ ok: () => true }),
      url: () => 'http://preview.internal/question',
      waitForLoadState: vi.fn(),
      evaluate: vi.fn(),
      locator: () => ({ ariaSnapshot: async () => 'Preview' }),
    })),
  };
  const browser = {
    isConnected: () => true,
    newContext: vi.fn(async () => context),
    close: vi.fn(),
  };
  launch.mockResolvedValueOnce(browser);
  const session = new QuestionBrowser({} as Env, 'conversation', 'execution');
  expect(await session.execute('snapshot', [])).toMatchObject({ success: false });
  expect(launch).not.toHaveBeenCalled();
  await session.open('http://preview.internal/one');
  const reply = await session.execute('screenshot', [], 'all');
  expect(reply.screenshots?.map((s) => [s.viewport, s.bytes.toString()])).toEqual([
    ['compact', '600'],
    ['standard', '900'],
    ['wide', '1200'],
  ]);
  expect(width).toBe(900);
  screenshot.mockRejectedValueOnce(new Error('capture failed'));
  await expect(session.execute('screenshot', [], 'compact')).rejects.toThrow('capture failed');
  expect(width).toBe(900);
  expect(context.newPage).toHaveBeenCalledOnce();
  await session.open('http://preview.internal/two');
  expect(outbound).toHaveBeenCalledWith({
    props: { conversationId: 'conversation', executionId: 'execution', assetsPrefix: undefined },
  });
  expect(launch).toHaveBeenCalledExactlyOnceWith(undefined, {
    outboundByHost: { 'preview.internal': outbound.mock.results[0].value },
    guardrails: { allowedDomains: [] },
  });
  expect(browser.newContext).toHaveBeenCalledTimes(2);
  expect(context.close).toHaveBeenCalledOnce();
  await session.close();
  expect(browser.close).toHaveBeenCalledOnce();
});

it('closes a browser that finishes launching after cancellation', async () => {
  const session = new QuestionBrowser({} as Env, 'conv', 'exec');
  const pending = Promise.withResolvers<{ close: () => void }>();
  launch.mockReturnValueOnce(pending.promise);
  const opening = session.open('http://preview.internal/question');
  await session.close();
  const close = vi.fn();
  pending.resolve({ close });
  await expect(opening).rejects.toThrow('session has ended');
  expect(close).toHaveBeenCalledOnce();
});
