import { Browser, DurableBrowserSessionStore, browserRun } from 'agents/browser';
import { browserTool } from 'agents/browser/ai-sdk';
import { asSchema } from 'ai';
import { exports as workerExports } from 'cloudflare:workers';
import { z } from 'zod';

import type { JsonValue } from '../../generated/types/serde_json/JsonValue.js';
import type { PrairieLearnContext } from '../conversation/prairielearn.js';
import { resolveQuestionPreview } from '../conversation/question-preview.js';
import {
  type SubmissionPreviewTarget,
  resolveSubmissionPreview,
} from '../conversation/submission-preview.js';
import { logEvent } from '../monitoring.js';
import type { ToolReply } from '../sandbox/codex.js';

import { attachLocalRouting } from './local-preview.js';
import { PREVIEW_ORIGIN, isAllowedCoursePreviewPath } from './preview-requests.js';

const PREVIEW_IDLE_MS = 60_000;

const Screenshot = z.object({
  type: z.literal('browser_screenshot'),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().max(1_000_000).base64(),
});

/** One turn owns the browser. Only the host can open an authenticated preview. */
export class QuestionPreviewSession {
  private browser?: Browser;
  private openedAt = 0;
  private lastActivityAt = 0;
  private reopenTool: 'preview_question' | 'preview_submission' = 'preview_question';
  private local?: Awaited<ReturnType<typeof attachLocalRouting>>;
  private pending = Promise.resolve();
  private readonly abort = new AbortController();

  constructor(
    private readonly env: Env,
    private readonly storage: DurableObjectStorage,
    private readonly context: PrairieLearnContext,
    private readonly executionId: string,
  ) {}

  private tool() {
    return browserTool({
      loader: this.env.LOADER,
      browser: {
        name: 'question',
        connect: async (options) => {
          if (!this.browser) {
            throw new Error('No open preview. Call preview_question or preview_submission first.');
          }
          return await this.browser.connect(options);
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
    return this.openPage('preview_question', () => resolveQuestionPreview(this.context, question));
  }

  openSubmission(target: SubmissionPreviewTarget) {
    return this.openPage('preview_submission', () =>
      resolveSubmissionPreview(this.context, target),
    );
  }

  private openPage(
    reopenTool: 'preview_question' | 'preview_submission',
    resolve: () => Promise<{ path: string; assetsPrefix?: string; text: string }>,
  ) {
    return this.run(async () => {
      await this.closePreview('replaced');
      const preview = await resolve();
      this.reopenTool = reopenTool;
      const url = new URL(preview.path, PREVIEW_ORIGIN);
      if (
        url.origin !== PREVIEW_ORIGIN ||
        !this.context.courseId ||
        !isAllowedCoursePreviewPath(this.context.courseId, 'GET', url.pathname)
      ) {
        throw new Error('Invalid question preview URL.');
      }
      const outbound = workerExports.CourseAgentPreviewOutbound({
        props: {
          conversationId: this.context.conversationId,
          executionId: this.executionId,
          assetsPrefix: preview.assetsPrefix,
        },
      });
      const binding = this.env.BROWSER;
      const local = this.env.LOCAL_PREVIEW_BROWSER === 'true';
      // Bind the proxy to this execution at acquisition. Never fall back to an
      // unrestricted HTTP browser launch when deployed.
      const browser = new Browser({
        provider: local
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
      this.browser = browser;
      this.openedAt = Date.now();
      try {
        // Retire any remaining session after a DO restart before attaching credentials.
        await browser.close();
        this.abort.signal.throwIfAborted();
        if (local) {
          this.local = await attachLocalRouting(browser, binding, outbound);
        }
        const session = browser.session();
        try {
          const result = await session.send({
            method: 'Page.navigate',
            sessionId: 'active',
            params: { url: url.href },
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
              return !!document.querySelector('.question-container');
            })()`,
            },
          });
          if (
            !z.object({ result: z.object({ value: z.literal(true) }) }).safeParse(ready).success
          ) {
            throw new Error('PrairieLearn did not render the question.');
          }
        } finally {
          await session.close();
        }
        this.lastActivityAt = Date.now();
        return { success: true, text: preview.text + '\nPreview opened in the active tab.' };
      } catch (error) {
        await this.closePreview('open_failed');
        return {
          success: false,
          text:
            preview.text +
            '\nCould not open preview: ' +
            (error instanceof Error ? error.message : String(error)),
        };
      }
    });
  }

  execute(code: string) {
    return this.run(async () => {
      if (!this.browser) {
        return {
          success: false,
          text: 'No open preview. Call preview_question or preview_submission first.',
        };
      }
      // The SDK can replace an expired browser with a blank tab. Only open() can restore a preview.
      if (Date.now() - this.lastActivityAt >= PREVIEW_IDLE_MS) {
        await this.closePreview('idle');
        return { success: false, text: `Preview expired. Call ${this.reopenTool} again.` };
      }
      const tool = this.tool();
      const output = await tool.execute({ code }, { abortSignal: this.abort.signal });
      this.lastActivityAt = Date.now();
      if (output.status === 'error') return { success: false, text: output.error };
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

  private async closePreview(reason: 'replaced' | 'open_failed' | 'idle' | 'turn_end') {
    const { local, browser } = this;
    if (!browser) return;
    this.local = undefined;
    this.browser = undefined;
    try {
      await local?.close();
    } finally {
      await browser.close();
      logEvent('question_preview_released', {
        executionId: this.executionId,
        reason,
        elapsedMs: Date.now() - this.openedAt,
      });
    }
  }

  async close() {
    this.abort.abort();
    await this.pending;
    await this.closePreview('turn_end');
  }
}
