import { expect, it, vi } from 'vitest';

import { fetchLocalPreview } from './local-preview.js';

vi.mock('@cloudflare/playwright', () => ({ connect: vi.fn() }));

it('follows grading redirects through the same private route and drops POST data on the GET', async () => {
  const url = 'http://preview.internal/pl/course/1/course_agent/tools/preview/question/7/preview';
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.redirect(url + '?variant_id=2', 302))
    .mockResolvedValueOnce(new Response('graded'));
  const result = await fetchLocalPreview(fetch, url, { method: 'POST', body: 'answer=42' });
  expect(await result?.text()).toBe('graded');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(new URL(url + '?variant_id=2'), { redirect: 'manual' });
});

it('blocks other origins before fetching and after a redirect', async () => {
  const external = 'https://example.org/';
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.redirect(external, 302));
  expect(await fetchLocalPreview(fetch, external, {})).toBeNull();
  expect(await fetchLocalPreview(fetch, 'http://preview.internal/preview', {})).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
});
