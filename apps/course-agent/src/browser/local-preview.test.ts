import type { Route } from 'playwright-core';
import { expect, it, vi } from 'vitest';

import { routeLocal } from './local-preview.js';

const url = 'http://preview.internal/pl/course/1/course_agent/tools/preview/question/7/preview';

async function routeRequest(request: { method: string; url: string }, redirect: string) {
  const fetch = vi.fn(async () => Response.redirect(redirect, 302));
  const route = { abort: vi.fn(), fulfill: vi.fn() };
  const goto = vi.fn();
  await routeLocal(
    {
      ...route,
      request: () => ({
        method: () => request.method,
        url: () => request.url,
        headers: () => ({}),
        postDataBuffer: () => null,
        frame: () => ({ goto }),
      }),
    } as unknown as Route,
    { fetch } as unknown as Fetcher,
  );
  return { ...route, fetch, goto };
}

it('has Chrome load the graded page itself, so reloading it does not submit again', async () => {
  const graded = `${url}?variant_id=2`;
  const { fetch, fulfill, goto } = await routeRequest({ method: 'POST', url }, graded);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fulfill).toHaveBeenCalledExactlyOnceWith({ status: 204 });
  expect(goto).toHaveBeenCalledExactlyOnceWith(graded, { waitUntil: 'commit' });
});

it('blocks other origins before fetching and after a redirect', async () => {
  const external = 'https://example.org/';
  const direct = await routeRequest({ method: 'GET', url: external }, external);
  expect(direct.fetch).not.toHaveBeenCalled();
  expect(direct.abort).toHaveBeenCalledOnce();
  for (const method of ['GET', 'POST']) {
    const redirected = await routeRequest({ method, url }, external);
    expect(redirected.fetch).toHaveBeenCalledOnce();
    expect(redirected.abort).toHaveBeenCalledOnce();
    expect(redirected.goto).not.toHaveBeenCalled();
  }
});
