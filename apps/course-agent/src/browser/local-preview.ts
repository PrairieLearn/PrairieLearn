import { Buffer } from 'node:buffer';

import type { Route } from 'playwright-core';

import { PREVIEW_ORIGIN } from './preview-requests.js';

export async function fetchLocalPreview(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
) {
  if (new URL(url).origin !== PREVIEW_ORIGIN) return null;
  let response = await fetch(url, { ...init, redirect: 'manual' });
  // Playwright only intercepts the first request in a redirect chain. Follow the
  // grading redirect here so Chrome never resolves preview.internal over DNS.
  if ([301, 302, 303].includes(response.status)) {
    const location = response.headers.get('location');
    if (!location || new URL(location, url).origin !== PREVIEW_ORIGIN) {
      return null;
    }
    response = await fetch(new URL(location, url), { redirect: 'manual' });
  }
  if (response.status >= 300 && response.status < 400) return null;
  return response;
}

// Wrangler's local Chrome binding only supports the HTTP launch API. Keep local pages
// on the same preview proxy without exposing the development server to the internet.
export async function routeLocal(route: Route, outbound: Fetcher) {
  const request = route.request();
  const contentType = request.headers()['content-type'];
  const response = await fetchLocalPreview(outbound.fetch.bind(outbound), request.url(), {
    method: request.method(),
    headers: contentType ? { 'Content-Type': contentType } : {},
    body: request.postDataBuffer(),
  });
  if (!response) return route.abort();
  const headers = Object.fromEntries(response.headers);
  // Playwright fulfills the request with the decoded bytes.
  delete headers['content-encoding'];
  delete headers['content-length'];
  delete headers['transfer-encoding'];
  await route.fulfill({
    status: response.status,
    headers,
    body: Buffer.from(await response.arrayBuffer()),
  });
}
