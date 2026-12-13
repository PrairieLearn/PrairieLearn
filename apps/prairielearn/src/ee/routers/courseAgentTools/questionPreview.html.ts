import { html, unsafeHtml } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { assetPath, compiledScriptTag, nodeModulesAssetPath } from '../../../lib/assets.js';
import type { UntypedResLocals } from '../../../lib/res-locals.types.js';

export function CourseAgentQuestionPreview({ resLocals }: { resLocals: UntypedResLocals }) {
  return html`
    <!doctype html>
    <html lang="en">
      <head>
        ${BaseHeadContents({
          resLocals,
          pageTitle: 'Question Preview',
          pageNote: resLocals.question.qid ?? undefined,
        })}
        ${compiledScriptTag('application.ts')}
        <meta
          name="mathjax-fonts-path"
          content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
        />
        ${compiledScriptTag('question.ts')}
        <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
        <script>
          document.urlPrefix = '${resLocals.urlPrefix}';
        </script>
        ${
          resLocals.question.type !== 'Freeform'
            ? html`
                <script src="${nodeModulesAssetPath('lodash/lodash.min.js')}"></script>
                <script src="${assetPath('javascripts/require.js')}"></script>
                <script src="${assetPath('localscripts/question.js')}"></script>
                <script src="${assetPath('localscripts/questionCalculation.js')}"></script>
              `
            : ''
        }
        ${unsafeHtml(resLocals.extraHeadersHtml)}
      </head>
      <body>
        <main id="content" class="container-fluid p-3">
          ${
            resLocals.question.sync_errors
              ? html`<div class="alert alert-danger" role="alert">
                  <strong>Sync error:</strong>
                  <pre class="mb-0 mt-2">${resLocals.question.sync_errors}</pre>
                </div>`
              : ''
          }
          ${
            resLocals.question.sync_warnings
              ? html`<div class="alert alert-warning" role="alert">
                  <strong>Sync warning:</strong>
                  <pre class="mb-0 mt-2">${resLocals.question.sync_warnings}</pre>
                </div>`
              : ''
          }
          ${QuestionContainer({ resLocals, questionContext: 'instructor' })}
        </main>
      </body>
    </html>
  `.toString();
}
