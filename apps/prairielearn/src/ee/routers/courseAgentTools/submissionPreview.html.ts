import { html } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { QuestionPreviewScripts } from '../../../components/QuestionPreviewScripts.js';
import { compiledScriptTag } from '../../../lib/assets.js';
import type { UntypedResLocals } from '../../../lib/res-locals.types.js';

export function CourseAgentSubmissionPreview({
  resLocals,
  targetSubmissionId,
}: {
  resLocals: UntypedResLocals;
  targetSubmissionId: string | null;
}) {
  const expandOlderSubmission =
    targetSubmissionId && resLocals.submission?.id !== targetSubmissionId
      ? targetSubmissionId
      : null;

  return html`
    <!doctype html>
    <html lang="en">
      <head>
        ${BaseHeadContents({
          resLocals,
          pageTitle: 'Submission Preview',
          pageNote: resLocals.question.qid ?? undefined,
        })}
        ${compiledScriptTag('application.ts')} ${QuestionPreviewScripts({ resLocals })}
      </head>
      <body>
        <main id="content" class="container-fluid p-3">
          ${QuestionContainer({
            resLocals,
            questionContext: 'manual_grading',
            questionRenderContext: 'manual_grading',
            showFooter: false,
          })}
        </main>
        ${
          expandOlderSubmission
            ? html`
                <script>
                  window.addEventListener('load', () => {
                    const toggle = document.querySelector(
                      '[data-bs-target="#submission-${expandOlderSubmission}-body"]',
                    );
                    if (toggle instanceof HTMLElement && toggle.classList.contains('collapsed')) {
                      if (toggle.closest('#more-submissions-collapser.collapse:not(.show)')) {
                        const more = document.querySelector(
                          '[data-bs-target="#more-submissions-collapser"]',
                        );
                        if (more instanceof HTMLElement && more.classList.contains('collapsed')) {
                          more.click();
                        }
                      }
                      toggle.click();
                    }
                  });
                </script>
              `
            : ''
        }
      </body>
    </html>
  `.toString();
}
