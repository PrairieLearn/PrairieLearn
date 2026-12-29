import {
  Browser,
  type BrowserSession,
  DurableBrowserSessionStore,
  browserRun,
} from 'agents/browser';
import { browserTool } from 'agents/browser/ai-sdk';
import { asSchema } from 'ai';
import { z } from 'zod';

import type { QuestionPreviewResponse } from '@prairielearn/course-agent-types';

import type { JsonValue } from '../../generated/types/serde_json/JsonValue.js';
import type { PrairieLearnContext } from '../conversation/prairielearn.js';
import { resolveQuestionPreview } from '../conversation/question-preview.js';
import { reportError } from '../monitoring.js';
import type { ToolReply } from '../sandbox/codex.js';

const IDLE_MS = 60_000;

/** Longer than the 60 s PrairieLearn may take to render a question. The SDK's default is 10 s. */
const NAVIGATION_TIMEOUT_MS = 65_000;

/** The text kept from an error page, and from the console of code that failed. */
const MAX_ERROR_CHARS = 2_000;

/** What the SDK leaves in place of an image that was inside other data. */
const OMITTED_IMAGE = /\[base64[^\]]* data omitted/;

const Screenshot = z.object({
  type: z.literal('browser_screenshot'),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().max(1_000_000).base64(),
});
const Tabs = z.object({
  targetInfos: z.array(z.object({ targetId: z.string(), type: z.string() })),
});
const Navigation = z.object({ errorText: z.string().optional() });
const PageCheck = z.object({ result: z.object({ value: z.string().nullable() }) });

/** Opens a question in a new tab. Returns the page's text if it is not the question. */
async function openPage(
  session: BrowserSession,
  url: string,
  cookie: QuestionPreviewResponse['previewCookie'],
  signal: AbortSignal,
) {
  // The first command starts the browser if none is open, and the turn may end meanwhile.
  const { targetInfos } = Tabs.parse(await session.send({ method: 'Target.getTargets' }));
  signal.throwIfAborted();
  // A new tab starts clean, and its page can't hold up closing the old one.
  await session.send({ method: 'Target.createTarget', params: { url: 'about:blank' } });
  for (const { targetId, type } of targetInfos) {
    if (type === 'page') {
      await session.send({ method: 'Target.closeTarget', params: { targetId } });
    }
  }
  await session.send({
    method: 'Network.setCookie',
    sessionId: 'active',
    params: {
      ...cookie,
      url,
      httpOnly: true,
      sameSite: 'Strict',
      secure: url.startsWith('https:'),
    },
  });
  const { errorText } = Navigation.parse(
    await session.send({
      method: 'Page.navigate',
      sessionId: 'active',
      timeoutMs: NAVIGATION_TIMEOUT_MS,
      params: { url },
    }),
  );
  if (errorText) throw new Error(errorText);
  // The browser shows HTTP error pages too, so look for the question itself.
  const check = await session.send({
    method: 'Runtime.evaluate',
    sessionId: 'active',
    timeoutMs: 30_000,
    params: {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        if (document.readyState !== 'complete') {
          await new Promise((resolve) => addEventListener('load', resolve, { once: true }));
        }
        if (document.querySelector('.question-container')) return null;
        return document.body.innerText.slice(0, ${MAX_ERROR_CHARS});
      })()`,
    },
  });
  return PageCheck.parse(check).result.value;
}

/** The conversation's browser for checking questions. It can reach only PrairieLearn. */
export class QuestionBrowser {
  private readonly browser: Browser;
  private readonly tool: ReturnType<typeof browserTool>;
  private turn = new AbortController();

  constructor(env: Env, storage: DurableObjectStorage) {
    this.browser = new Browser({
      name: 'question',
      store: new DurableBrowserSessionStore(storage),
      provider: browserRun(env.BROWSER, {
        keepAliveMs: IDLE_MS,
        guardrails: { allowedDomains: [new URL(env.PL_SERVICE_URL).hostname] },
      }),
    });
    this.tool = browserTool({ browser: this.browser, loader: env.LOADER });
  }

  async spec() {
    return {
      // Codex receives images directly. The AI SDK's default adapter reserves them for the UI.
      description: this.tool.description.replace(
        'The user sees the image; you get a short text summary.',
        'You receive the image directly. The user does not see it. Do not return anything else with the screenshot, such as page text, or you will not get the image.',
      ),
      inputSchema: (await asSchema(this.tool.inputSchema).jsonSchema) as JsonValue,
    };
  }

  /** Lets a new turn use the browser. */
  startTurn() {
    this.turn = new AbortController();
  }

  /** Opens a question, named by its directory under `questions/`, such as `addNumbers`. */
  async open(context: PrairieLearnContext, question: string): Promise<ToolReply> {
    const { signal } = this.turn;
    // Runs of the browser tool take the same lock, so calls keep their order.
    const session = this.browser.session({ lock: true });
    try {
      await session.lock({ signal });
      const { url, cookie, text } = await resolveQuestionPreview(context, question, signal);
      try {
        const errorPage = await openPage(session, url, cookie, signal);
        if (errorPage === null) {
          return { success: true, text: `${text}\nPreview opened in the active tab.` };
        }
        // The page's text stays out of error reports, which must not include course content.
        reportError(new Error('PrairieLearn did not render the question.'));
        return { success: false, text: `${text}\nCould not open preview:\n${errorPage}` };
      } catch (error) {
        // The turn's end can't close a browser that was still starting, so close it here.
        if (signal.aborted) await this.browser.close();
        else reportError(error);
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, text: `${text}\nCould not open preview: ${message}` };
      }
    } finally {
      await session.close();
    }
  }

  async run(code: string): Promise<ToolReply> {
    const output = await this.tool.execute({ code }, { abortSignal: this.turn.signal });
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
    const content = this.tool.toModelOutput({ output });
    const text = content.type === 'text' ? content.value : JSON.stringify(content.value);
    return {
      success: true,
      text: OMITTED_IMAGE.test(text)
        ? `${text}\nYou did not get the image because you returned it with other data. Take the screenshot again and return nothing else with it.`
        : text,
    };
  }

  /** Closes the browser when a turn ends. Calls then fail until the next turn starts. */
  close() {
    this.turn.abort();
    return this.browser.close();
  }
}
