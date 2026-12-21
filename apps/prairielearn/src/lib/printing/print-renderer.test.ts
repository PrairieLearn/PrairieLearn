import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PrintRenderer } from './print-renderer.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const options = {
  url: 'http://localhost/render',
  browserOrigin: 'https://example.com',
  html: '',
};
const output = { label: 'test', produce: async () => '' };
const cloudflare = { accountId: 'test', apiToken: 'test' };
const browserEndpoint =
  'wss://api.cloudflare.com/client/v4/accounts/test/browser-run/devtools/browser';

describe('Cloudflare browser connection retries', () => {
  it('bounds retries for throttling responses', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockRejectedValue(new Error(`WebSocket error: ${browserEndpoint} 429 Too Many Requests`));
    const renderer = new PrintRenderer({ cloudflare, cloudflareConnectionRetries: 3 });
    try {
      await expect(renderer.render(options, output)).rejects.toThrow('429');
      expect(connect).toHaveBeenCalledTimes(4);
    } finally {
      await renderer.close();
    }
  }, 15_000);

  it('retries temporary unavailability but stops on authentication failures', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockRejectedValueOnce(
        new Error(`WebSocket error: ${browserEndpoint} 503 Service Unavailable`),
      )
      .mockRejectedValue(new Error(`WebSocket error: ${browserEndpoint} 401 Unauthorized`));
    const renderer = new PrintRenderer({ cloudflare, cloudflareConnectionRetries: 3 });
    try {
      await expect(renderer.render(options, output)).rejects.toThrow('401');
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      await renderer.close();
    }
  });

  it('preserves printing defaults and respects the remaining render deadline', async () => {
    const connect = vi
      .spyOn(chromium, 'connectOverCDP')
      .mockRejectedValue(new Error(`WebSocket error: ${browserEndpoint} 429 Too Many Requests`));
    for (const overrides of [{}, { cloudflareConnectionRetries: 3, timeoutMs: 100 }]) {
      const renderer = new PrintRenderer({ cloudflare, ...overrides });
      try {
        await expect(renderer.render(options, output)).rejects.toThrow('429');
      } finally {
        await renderer.close();
      }
    }
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
