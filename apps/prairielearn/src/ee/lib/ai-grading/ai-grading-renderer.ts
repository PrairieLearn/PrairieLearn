import { config } from '../../../lib/config.js';
import { PrintRenderer, type RenderPageOptions } from '../../../lib/printing/print-renderer.js';
import type { PrintablePageOutput } from '../../../lib/printing/printable-page-output.js';
import { RenderQueue } from '../../../lib/printing/render-queue.js';

let state: { renderer: PrintRenderer; queue: RenderQueue } | null = null;

export async function renderForAiGrading<T>(
  options: RenderPageOptions,
  output: PrintablePageOutput<T>,
): Promise<T> {
  state ??= {
    renderer: new PrintRenderer({
      cloudflare:
        config.printingCloudflareAccountId && config.printingCloudflareApiToken
          ? {
              accountId: config.printingCloudflareAccountId,
              apiToken: config.printingCloudflareApiToken,
            }
          : undefined,
      maxConcurrentRenders: 1,
      cloudflareConnectionRetries: 3,
    }),
    queue: new RenderQueue(1, 100),
  };
  const { renderer, queue } = state;
  // Background grading can wait longer than an interactive preview. Acquire admission before
  // starting the render deadline or minting its short-lived asset credential.
  return await queue.run(
    async () => await renderer.render(options, output),
    5 * 60_000,
    output.label,
    options.signal,
  );
}

export async function closeAiGradingRenderer(): Promise<void> {
  const current = state;
  state = null;
  current?.queue.rejectAll(new Error('The AI grading renderer has been closed'));
  await current?.renderer.close();
}
