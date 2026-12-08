import { compiledScriptTag, compiledStylesheetTag } from '@prairielearn/compiled-assets';
import { html, unsafeHtml } from '@prairielearn/html';

import { InstructorInfoPanel } from '../../components/InstructorInfoPanel.js';
import { PageLayout } from '../../components/PageLayout.js';
import { QuestionContainer } from '../../components/QuestionContainer.js';
import { assetPath, nodeModulesAssetPath } from '../../lib/assets.js';
import type { CopyTarget } from '../../lib/copy-content.js';
import type { UntypedResLocals } from '../../lib/res-locals.types.js';

import { AboutThisQuestionModal } from './AboutThisQuestion.js';
import type { PublicQuestionDetails } from './publicQuestionPreview.js';

export function PublicQuestionPreview({
  resLocals,
  independentScrolling,
  questionCopyTargets,
  details,
}: {
  independentScrolling: boolean;
  resLocals: UntypedResLocals;
  questionCopyTargets: CopyTarget[] | null;
  details?: PublicQuestionDetails;
}) {
  const headerActions = details
    ? html`
        <div class="d-flex flex-grow-1 align-items-center gap-2">
          <button
            type="button"
            class="btn btn-sm btn-link text-white"
            aria-label="About this question"
            title="About this question"
            aria-haspopup="dialog"
            data-bs-toggle="modal"
            data-bs-target="#aboutThisQuestionModal"
          >
            <i class="bi bi-info-circle" aria-hidden="true"></i>
          </button>
          ${
            details.reuseOptions.copy || details.reuseOptions.link
              ? html`
                  <button
                    type="button"
                    class="btn btn-sm btn-outline-light text-nowrap ms-auto"
                    data-bs-toggle="modal"
                    data-bs-target="#copyQuestionModal"
                  >
                    Add to course
                  </button>
                `
              : ''
          }
        </div>
      `
    : undefined;
  return PageLayout({
    resLocals,
    pageTitle: resLocals.question.qid,
    navContext: {
      type: 'public',
      page: 'public_question',
      subPage: 'preview',
    },
    options: {
      contentContainerClassName: independentScrolling ? 'question-page-layout' : '',
      pageNote: 'Public Preview',
    },
    headContent: html`
      ${independentScrolling ? compiledStylesheetTag('questionLayout.css') : ''}
      <meta
        name="mathjax-fonts-path"
        content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
      />
      ${compiledScriptTag('question.ts')}
      <script src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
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
    `,
    content: html`
      <div class="row question-page-row">
        <div
          class="col-lg-9 col-sm-12 question-page-question"
          ${independentScrolling ? html`role="region" aria-label="Question" tabindex="0"` : ''}
        >
          ${details ? html`<p class="small text-muted mb-2">Student preview</p>` : ''}
          ${QuestionContainer({ resLocals, questionContext: 'public', questionCopyTargets, headerActions, reuseOptions: details?.reuseOptions })}
        </div>
        <div
          class="col-lg-3 col-sm-12 question-page-sidebar"
          ${independentScrolling ? html`role="region" aria-label="Question information" tabindex="0"` : ''}
        >
          ${
            !details
              ? html`
                  <div class="card mb-3">
                    <div class="card-header bg-secondary text-white">
                      <h2>Student view placeholder</h2>
                    </div>
                    <div class="card-body">
                      <div class="d-flex justify-content-center">
                        In student views this area is used for assessment and score info.
                      </div>
                    </div>
                  </div>
                `
              : ''
          }
          ${InstructorInfoPanel({
            course: resLocals.course,
            question: resLocals.question,
            variant: resLocals.variant,
            questionContext: 'public',
            authz_data: resLocals.authz_data,
            csrfToken: resLocals.__csrf_token,
          })}
        </div>
      </div>
      ${details ? AboutThisQuestionModal({ course: resLocals.course, details }) : ''}
    `,
  });
}
