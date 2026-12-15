import { launch } from '@cloudflare/playwright';
import { exports as workerExports } from 'cloudflare:workers';
// The Cloudflare package's extensionless type re-exports do not resolve under NodeNext.
import type { Browser, Page } from 'playwright-core';

import { PREVIEW_WIDTHS, PreviewViewportSchema } from '@prairielearn/course-agent-types';

import type {
  BrowserAction,
  BrowserTool,
  ScreenshotViewport,
  ToolReply,
} from '../sandbox/codex.js';

import { routeLocal } from './local-preview.js';
import { PREVIEW_ORIGIN } from './preview-requests.js';

async function settle(page: Page) {
  await page.waitForLoadState('load');
  if (!page.url().startsWith(PREVIEW_ORIGIN + '/')) {
    throw new Error('The question preview is no longer open.');
  }
  await page.evaluate(`Promise.race([
    Promise.resolve(window.MathJax?.startup?.promise)
      .then(() => window.MathJax?.typesetPromise?.())
      .then(() => document.fonts.ready).then(() => undefined),
    new Promise(resolve => setTimeout(resolve, 3000))
  ])`);
}

async function interact(page: Page, action: BrowserAction) {
  const target = action.target;
  const locator =
    'selector' in target
      ? page.locator('css=' + target.selector)
      : page.getByRole(target.role, { name: target.name, exact: true });
  switch (action.type) {
    case 'click':
      await locator.click();
      break;
    case 'fill':
      await locator.fill(action.value);
      break;
    case 'select':
      await locator.selectOption({ value: action.value });
      break;
    case 'press':
      await locator.press(action.key);
      break;
  }
}

/** One turn owns one browser. A preview replaces the page, including its cookies and storage. */
export class QuestionBrowser {
  private browser?: Browser;
  private page?: Page;
  private errors: string[] = [];
  private pending = Promise.resolve();
  private closed = false;
  private assetsPrefix?: string;

  constructor(
    private readonly env: Env,
    private readonly conversationId: string,
    private readonly executionId: string,
  ) {}

  // Codex may issue parallel calls. Serialize both question resolution and page operations.
  run(operation: () => Promise<ToolReply>) {
    const result = this.pending.then(() => {
      if (this.closed) throw new Error('The preview session has ended.');
      return operation();
    });
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async close() {
    this.closed = true;
    await this.browser?.close();
  }

  async open(url: string, assetsPrefix?: string) {
    if (this.closed || new URL(url).origin !== PREVIEW_ORIGIN) {
      throw new Error('Invalid preview session or URL.');
    }
    if (this.browser?.isConnected()) await this.page?.context().close();
    this.page = undefined;
    // Outbound routes are fixed when a Browser Run session is acquired.
    if (this.assetsPrefix !== assetsPrefix && this.browser?.isConnected()) {
      await this.browser.close();
    }
    const local = this.env.LOCAL_PREVIEW_BROWSER === 'true';
    const outbound = workerExports.CourseAgentPreviewOutbound({
      props: { conversationId: this.conversationId, executionId: this.executionId, assetsPrefix },
    });
    if (!this.browser?.isConnected()) {
      this.assetsPrefix = assetsPrefix;
      const browser: Browser = await launch(
        this.env.BROWSER,
        local
          ? {}
          : {
              outboundByHost: { 'preview.internal': outbound },
              guardrails: { allowedDomains: [] },
            },
      );
      this.browser = browser;
      if (this.closed) {
        await this.browser.close();
        throw new Error('The preview session has ended.');
      }
    }
    const context = await this.browser.newContext({
      viewport: { width: PREVIEW_WIDTHS.standard, height: 800 },
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    try {
      context.setDefaultTimeout(8000);
      context.setDefaultNavigationTimeout(30000);
      if (local) {
        await context.routeWebSocket('**/*', (socket) => socket.close());
        await context.route('**/*', (route) => routeLocal(route, outbound));
      }
      const page = await context.newPage();
      this.errors = [];
      const report = (message: string) => {
        if (this.errors.length < 10) this.errors.push(message.slice(0, 500));
      };
      page.on('pageerror', (error) => report(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') report(message.text());
      });
      const response = await page.goto(url);
      if (!response?.ok()) {
        throw new Error('Question preview failed (HTTP ' + response?.status + ').');
      }
      const text = await this.snapshot(page);
      this.page = page;
      return text;
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  private async snapshot(page: Page) {
    await settle(page);
    const tree = await page.locator('body').ariaSnapshot();
    // Numeric inputs often have identical accessible names. Include CSS targets for them.
    const inputs = await page.evaluate<string>(`Array.from(document.querySelectorAll(
        'input:not([type=hidden],[type=checkbox],[type=radio])[name], textarea[name], select[name]'
      ))
      .slice(0, 80).map(el => el.localName + '[name="' + CSS.escape(el.name) + '"]' +
        (el.localName === 'select' ? ' options: ' + Array.from(el.options, o => o.label + '=' + o.value).join(', ') : ''))
      .join('\\n')`);
    return [
      tree.slice(0, 16000),
      inputs && 'Inputs:\n' + inputs.slice(0, 4000),
      this.errors.length ? 'Browser errors:\n' + this.errors.join('\n') : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  async execute(
    tool: BrowserTool,
    actions: BrowserAction[],
    viewport: ScreenshotViewport = 'standard',
  ): Promise<ToolReply> {
    const page = this.page;
    if (!page || page.isClosed() || !this.browser?.isConnected()) {
      return { success: false, text: 'No open question. Call preview_question first.' };
    }
    if (tool === 'screenshot') {
      const original = page.viewportSize()!;
      const screenshots: NonNullable<ToolReply['screenshots']> = [];
      try {
        for (const size of viewport === 'all' ? PreviewViewportSchema.options : [viewport]) {
          const width = PREVIEW_WIDTHS[size];
          if (page.viewportSize()?.width !== width) {
            await page.setViewportSize({ ...original, width });
          }
          await settle(page);
          const bytes = await page.screenshot({
            type: 'jpeg',
            quality: 85,
            fullPage: true,
            animations: 'disabled',
          });
          screenshots.push({ viewport: size, bytes });
        }
        return { success: true, text: 'Full-page question preview', screenshots };
      } finally {
        if (!page.isClosed() && page.viewportSize()?.width !== original.width) {
          await page.setViewportSize(original);
        }
      }
    }
    for (const action of actions) await interact(page, action);
    return { success: true, text: await this.snapshot(page) };
  }
}
