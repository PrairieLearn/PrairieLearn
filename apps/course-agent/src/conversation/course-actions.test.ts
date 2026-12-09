import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchCourseActionCatalog } from './course-actions.js';

const context = {
  plUrl: 'https://pl.test',
  serviceToken: 'token',
  conversationId: 'conv-1',
  courseId: '42',
};

describe('fetchCourseActionCatalog', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches and parses the course action catalog', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        actions: {
          issues_close: {
            description: 'Close open issues.',
            input: { type: 'object', properties: { issue_ids: { type: 'array' } } },
          },
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();

    const result = await fetchCourseActionCatalog(context, { onError });

    expect(result).toEqual({
      status: 'loaded',
      actions: {
        issues_close: {
          description: 'Close open issues.',
          input: { type: 'object', properties: { issue_ids: { type: 'array' } } },
        },
      },
    });
    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('https://pl.test/pl/course/42/course_agent/tools/actions'),
      expect.objectContaining({
        redirect: 'manual',
        headers: {
          Authorization: 'Bearer token',
          'X-Course-Agent-Conversation': 'conv-1',
        },
      }),
    );
  });

  it('returns unavailable without calling onError when courseId is missing or the route is absent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    expect(
      await fetchCourseActionCatalog({ ...context, courseId: undefined }, { onError }),
    ).toEqual({ status: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 302, headers: { location: '/pl/login' } })),
    );
    expect(await fetchCourseActionCatalog(context, { onError })).toEqual({ status: 'unavailable' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Not found', { status: 404 })),
    );
    expect(await fetchCourseActionCatalog(context, { onError })).toEqual({ status: 'unavailable' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports unexpected HTTP or schema errors and returns failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ message: 'Internal error' }, { status: 500 })),
    );
    const onError = vi.fn();
    expect(await fetchCourseActionCatalog(context, { onError })).toEqual({ status: 'failed' });
    expect(onError).toHaveBeenCalledOnce();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ bad: true })),
    );
    expect(await fetchCourseActionCatalog(context, { onError })).toEqual({ status: 'failed' });
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('does not report errors when aborted by caller signal', async () => {
    const abort = new AbortController();
    abort.abort(new Error('stopped'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        throw init?.signal?.reason ?? new Error('aborted');
      }),
    );
    const onError = vi.fn();

    expect(await fetchCourseActionCatalog(context, { signal: abort.signal, onError })).toEqual({
      status: 'failed',
    });
    expect(onError).not.toHaveBeenCalled();
  });
});
