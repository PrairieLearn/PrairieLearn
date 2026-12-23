import { html } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { QuestionPreviewScripts } from '../../../components/QuestionPreviewScripts.js';
import { compiledScriptTag } from '../../../lib/assets.js';
import type { UntypedResLocals } from '../../../lib/res-locals.types.js';

export function CourseAgentPreview({
  resLocals,
  pageTitle,
  questionContext,
}: {
  resLocals: UntypedResLocals;
  pageTitle: string;
  questionContext: 'instructor' | 'manual_grading';
}) {
  const manualGrading = questionContext === 'manual_grading';
  return html`
    <!doctype html>
    <html lang="en">
      <head>
        ${BaseHeadContents({
          resLocals,
          pageTitle,
          pageNote: resLocals.question.qid ?? undefined,
        })}
        ${compiledScriptTag('application.ts')} ${QuestionPreviewScripts({ resLocals })}
      </head>
      <body>
        <main id="content" class="container-fluid p-3">
          ${QuestionContainer({
            resLocals,
            questionContext,
            questionRenderContext: manualGrading ? 'manual_grading' : undefined,
            showFooter: manualGrading ? false : undefined,
          })}
        </main>
      </body>
    </html>
  `.toString();
}
