import { Buffer } from 'node:buffer';

import type { Browser } from 'agents/browser';
import type { Browser as LocalBrowser, Route } from 'playwright-core';
import { z } from 'zod';

import { PREVIEW_ORIGIN } from './preview-requests.js';

// Wrangler's local Chrome binding only supports the HTTP launch API. Keep local pages
// on the same preview proxy without exposing the development server to the internet.
export async function routeLocal(route: Route, outbound: Fetcher) {
  const request = route.request();
  if (new URL(request.url()).origin !== PREVIEW_ORIGIN) return route.abort();
  const contentType = request.headers()['content-type'];
  let response = await outbound.fetch(request.url(), {
    method: request.method(),
    headers: contentType ? { 'Content-Type': contentType } : {},
    body: request.postDataBuffer(),
    redirect: 'manual',
  });
  // Playwright only intercepts the first request in a redirect chain. Follow redirects
  // here so Chrome never resolves preview.internal over DNS.
  const location = response.headers.get('Location');
  if (location) {
    const target = new URL(location, request.url());
    if (target.origin !== PREVIEW_ORIGIN) return route.abort();
    if (request.method() === 'POST') {
      // Chrome must load the graded page itself, or reloading it would submit the answer again.
      await route.fulfill({ status: 204 });
      await request.frame().goto(target.href, { waitUntil: 'commit' });
      return;
    }
    response = await outbound.fetch(target, { redirect: 'manual' });
  }
  if (response.status >= 300 && response.status < 400) return route.abort();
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
      // A viewport set here would come back on every page load and override the width Scout chose.
      viewport: null,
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
