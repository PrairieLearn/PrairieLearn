/* eslint-disable @html-eslint/head-order -- MathJax reads its font-path metadata synchronously during initialization. */
import * as cheerio from 'cheerio';

import { html, unsafeHtml } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { compiledScriptTag, nodeModulesAssetPath } from '../../../lib/assets.js';
import { serializePrintDocument } from '../../../lib/client/printing/print-document.js';
import { initializeQuestionRendering } from '../../../lib/client/question-rendering.js';
import { config } from '../../../lib/config.js';
import { getPrintRenderer } from '../../../lib/printing/index.js';
import type { PrintAssetScope } from '../../../lib/printing/print-asset-access.js';

import { stripHtmlForAiGrading } from './ai-grading-render.js';

// https://mimesniff.spec.whatwg.org/#javascript-mime-type
const JAVASCRIPT_MIME_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);

/** Prepare a single panel in isolation so authored IDs and scripts retain their original meaning. */
export async function prepareCanvasHtmlForAiGrading({
  panelHtml,
  extraHeadersHtml,
  urlPrefix,
  assetScope,
}: {
  panelHtml: string;
  extraHeadersHtml: string;
  urlPrefix: string;
  assetScope: Omit<Extract<PrintAssetScope, { purpose: 'ai_grading' }>, 'purpose'>;
}): Promise<string> {
  const panel = cheerio.load(panelHtml, null, false);
  const hasExecutableScript = panel('script')
    .toArray()
    .some((script) => {
      const type = (panel(script).attr('type') ?? '').toLowerCase();
      return type === '' || type === 'module' || JAVASCRIPT_MIME_TYPES.has(type.trim());
    });
  // Shared dependencies alone don't imply that this particular panel needs a browser.
  if (panel('canvas').length === 0 && !hasExecutableScript) {
    return await stripHtmlForAiGrading(panelHtml);
  }
  const documentHtml = html`
    <!doctype html>
    <html lang="en" data-print-status="preparing">
      <head>
        <meta
          name="mathjax-fonts-path"
          content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
        />
        <script>
          document.urlPrefix = ${unsafeHtml(JSON.stringify(urlPrefix).replaceAll('<', '\\u003c'))};
          (${unsafeHtml(initializeQuestionRendering.toString())})(true);
        </script>
        ${BaseHeadContents({ resLocals: {}, pageTitle: 'AI grading canvas rendering' })}
        <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
        ${compiledScriptTag('ai-grading-canvas-client.ts')} ${unsafeHtml(extraHeadersHtml)}
      </head>
      <body>
        ${unsafeHtml(panelHtml)}
      </body>
    </html>
  `.toString();
  const preparedHtml = await getPrintRenderer().render(
    {
      url: new URL(
        `${urlPrefix}/ai-grading-canvas`,
        `${config.serverType}://localhost:${config.serverPort}`,
      ).href,
      browserOrigin: config.serverCanonicalHost ?? undefined,
      html: documentHtml,
      runScripts: true,
      assetScope: { ...assetScope, purpose: 'ai_grading' },
    },
    {
      label: 'AI grading canvases',
      produce: async (page) => await page.locator('body').evaluate(serializePrintDocument),
    },
  );
  // The serializer preserves clonable shadow roots; expose their contents to the HTML prompt parser.
  const $ = cheerio.load(preparedHtml);
  $('template[shadowrootmode]').each((_, template) => {
    $(template).replaceWith($(template).html() ?? '');
  });
  return await stripHtmlForAiGrading($('body').html() ?? '');
}
