import { Buffer } from 'node:buffer';

import type { Browser } from 'agents/browser';
import type { Browser as LocalBrowser, Route } from 'playwright-core';
import { z } from 'zod';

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
async function routeLocal(route: Route, outbound: Fetcher) {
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

// Miniflare has no outboundByHost. Keep Playwright attached to intercept
// requests while Cloudflare's browserTool drives the same tab via CDP.
export async function attachLocalRouting(browser: Browser, binding: BrowserRun, outbound: Fetcher) {
  // Imported here so that deployed builds, which never call this, leave Playwright out.
  const { connect } = await import('@cloudflare/playwright');
  const { sessionId } = await browser.resolve();
  const local: LocalBrowser = await connect(binding, sessionId);
  try {
    const context = await local.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 900, height: 800 },
    });
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.route('**/*', (route) => routeLocal(route, outbound));
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const { targetInfo } = z
      .object({ targetInfo: z.object({ targetId: z.string() }) })
      .parse(await cdp.send('Target.getTargetInfo'));
    await cdp.detach();
    const session = browser.session();
    try {
      await session.attachToTarget({ targetId: targetInfo.targetId });
    } finally {
      await session.close();
    }
    return local;
  } catch (error) {
    await local.close();
    throw error;
  }
}
