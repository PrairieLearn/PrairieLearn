import { html } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { QuestionPreviewScripts } from '../../../components/QuestionPreviewScripts.js';
import { compiledScriptTag } from '../../../lib/assets.js';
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
        ${compiledScriptTag('application.ts')} ${QuestionPreviewScripts({ resLocals })}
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
