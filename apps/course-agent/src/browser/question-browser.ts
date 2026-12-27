import { Browser, DurableBrowserSessionStore, browserRun } from 'agents/browser';
import { browserTool } from 'agents/browser/ai-sdk';
import { asSchema } from 'ai';
import { exports as workerExports } from 'cloudflare:workers';
import { z } from 'zod';

import type { JsonValue } from '../../generated/types/serde_json/JsonValue.js';
import type { PrairieLearnContext } from '../conversation/prairielearn.js';
import { resolveQuestionPreview } from '../conversation/question-preview.js';
import { logEvent, reportError } from '../monitoring.js';
import type { ToolReply } from '../sandbox/codex.js';

import { attachLocalRouting } from './local-preview.js';
import { PREVIEW_ORIGIN, PREVIEW_REQUEST_TIMEOUT_MS } from './preview-requests.js';

/** Set in `wrangler.jsonc`, so deployed builds leave out the local code and Playwright. */
declare const LOCAL_PREVIEW_BROWSER: boolean;

const PREVIEW_IDLE_MS = 60_000;

/** The text kept from an error page, and from the console of code that failed. */
const MAX_ERROR_CHARS = 2_000;

const Screenshot = z.object({
  type: z.literal('browser_screenshot'),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().max(1_000_000).base64(),
});

interface OpenPreview {
  /** Names this preview in its page's requests, which are refused once it closes. */
  id: string;
  browser: Browser;
  openedAt: number;
  local?: Awaited<ReturnType<typeof attachLocalRouting>>;
}

/** One turn owns the browser. Only the host can open an authenticated preview. */
export class QuestionPreviewSession {
  private preview?: OpenPreview;
  private pending = Promise.resolve();
  private readonly abort = new AbortController();

  constructor(
    private readonly env: Env,
    private readonly storage: DurableObjectStorage,
    private readonly context: PrairieLearnContext,
  ) {}

  /** The preview whose requests may reach PrairieLearn, if one is open. */
  get previewId() {
    return this.abort.signal.aborted ? undefined : this.preview?.id;
  }

  private tool() {
    return browserTool({
      loader: this.env.LOADER,
      browser: {
        name: 'question',
        connect: async (options) => {
          if (!this.preview) throw new Error('No open question. Call preview_question first.');
          const connection = await this.preview.browser.connect(options);
          // The SDK replaces an expired browser with a blank one. Only open() can restore a preview.
          if (connection.restarted) {
            connection.cdp.disconnect();
            await this.closePreview('expired');
            throw new Error('Preview expired. Call preview_question again.');
          }
          return connection;
        },
      },
    });
  }

  async spec() {
    const tool = this.tool();
    // Codex receives images directly. The AI SDK's default adapter reserves them for the UI.
    return {
      description: tool.description.replace(
        'The user sees the image; you get a short text summary.',
        'You receive the image directly. The user does not see it.',
      ),
      inputSchema: (await asSchema(tool.inputSchema).jsonSchema) as JsonValue,
    };
  }

  // Cloudflare serializes tool calls, but question replacement must use the same queue.
  private run(operation: () => Promise<ToolReply>) {
    const result = this.pending.then(() => {
      this.abort.signal.throwIfAborted();
      return operation();
    });
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  open(question: string) {
    return this.run(async () => {
      await this.closePreview('replaced');
      const { signal } = this.abort;
      const { path, text } = await resolveQuestionPreview(this.context, question, signal);
      const id = crypto.randomUUID();
      const outbound = workerExports.CourseAgentPreviewOutbound({
        props: { conversationId: this.context.conversationId, previewId: id },
      });
      const binding = this.env.BROWSER;
      // Bind the proxy to this preview at acquisition. Never fall back to an
      // unrestricted HTTP browser launch when deployed.
      const browser = new Browser({
        provider: LOCAL_PREVIEW_BROWSER
          ? browserRun(binding, {
              keepAliveMs: PREVIEW_IDLE_MS,
              guardrails: { allowedDomains: ['preview.internal'] },
            })
          : browserRun(
              {
                fetch: binding.fetch.bind(binding),
                closeSession: binding.closeSession.bind(binding),
                acquire: async (options) => {
                  try {
                    return await binding.acquire({
                      guardrails: { allowedDomains: [] },
                      outboundByHost: { 'preview.internal': outbound },
                      keepAlive: options?.keepAlive,
                    });
                  } catch (cause) {
                    // The SDK otherwise retries a missing acquire() via HTTP without the outbound Worker.
                    throw new Error('Could not acquire a restricted browser session.', { cause });
                  }
                },
              },
              { keepAliveMs: PREVIEW_IDLE_MS },
            ),
        store: new DurableBrowserSessionStore(this.storage),
        name: 'question',
      });
      const preview: OpenPreview = { id, browser, openedAt: Date.now() };
      this.preview = preview;
      // Kept out of the error, because error reports must not include course content.
      let pageText = '';
      try {
        // Retire any remaining session after a DO restart before attaching credentials.
        await browser.close();
        if (LOCAL_PREVIEW_BROWSER) {
          preview.local = await attachLocalRouting(browser, binding, outbound);
        }
        signal.throwIfAborted();
        const session = browser.session();
        // Stop waiting for the page when the turn ends.
        signal.addEventListener('abort', () => void session.close(), { once: true });
        try {
          const result = await session.send({
            method: 'Page.navigate',
            sessionId: 'active',
            // The SDK's 10 s default is shorter than PrairieLearn may take to render a question.
            timeoutMs: PREVIEW_REQUEST_TIMEOUT_MS + 5_000,
            params: { url: PREVIEW_ORIGIN + path },
          });
          const navigation = z.object({ errorText: z.string().optional() }).parse(result);
          if (navigation.errorText) throw new Error(navigation.errorText);
          // CDP also commits HTTP error pages. Verify the preview before enabling the tool.
          const ready = await session.send({
            method: 'Runtime.evaluate',
            sessionId: 'active',
            timeoutMs: 30_000,
            params: {
              awaitPromise: true,
              returnByValue: true,
              expression: `(async () => {
              if (document.readyState !== 'complete') {
                await new Promise(resolve => window.addEventListener('load', resolve, {once:true}));
              }
              if (document.querySelector('.question-container')) return null;
              return document.body.innerText.slice(0, ${MAX_ERROR_CHARS});
            })()`,
            },
          });
          const errorPage = z
            .object({ result: z.object({ value: z.string().nullable() }) })
            .parse(ready).result.value;
          if (errorPage !== null) {
            pageText = `\nIts page says:\n${errorPage}`;
            throw new Error('PrairieLearn did not render the question.');
          }
        } finally {
          await session.close();
        }
        return { success: true, text: text + '\nPreview opened in the active tab.' };
      } catch (error) {
        if (!signal.aborted) reportError(error);
        await this.closePreview('open_failed');
        return {
          success: false,
          text:
            text +
            '\nCould not open preview: ' +
            (error instanceof Error ? error.message : String(error)) +
            pageText,
        };
      }
    });
  }

  execute(code: string) {
    return this.run(async () => {
      const tool = this.tool();
      const output = await tool.execute({ code }, { abortSignal: this.abort.signal });
      if (output.status === 'error') {
        const logs = output.logs?.join('\n').slice(-MAX_ERROR_CHARS);
        return {
          success: false,
          text: [output.error, output.notice, logs].filter(Boolean).join('\n'),
        };
      }
      const screenshot = Screenshot.safeParse(output.result);
      if (screenshot.success) {
        const { mediaType, data } = screenshot.data;
        return {
          success: true,
          text: output.notice ?? 'Captured preview screenshot.',
          imageUrl: `data:${mediaType};base64,${data}`,
        };
      }
      const content = tool.toModelOutput({ output });
      return {
        success: true,
        text: content.type === 'text' ? content.value : JSON.stringify(content.value),
      };
    });
  }

  private async closePreview(reason: 'replaced' | 'open_failed' | 'expired' | 'turn_end') {
    const { preview } = this;
    if (!preview) return;
    this.preview = undefined;
    try {
      await preview.local?.close();
    } finally {
      await preview.browser.close();
      logEvent('question_preview_released', {
        conversationId: this.context.conversationId,
        reason,
        elapsedMs: Date.now() - preview.openedAt,
      });
    }
  }

  async close() {
    this.abort.abort();
    await this.pending;
    await this.closePreview('turn_end');
  }
}
