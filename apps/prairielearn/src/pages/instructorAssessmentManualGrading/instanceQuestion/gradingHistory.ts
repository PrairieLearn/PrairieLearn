import { HttpStatusError } from '@prairielearn/error';
import { formatDateYMDHM } from '@prairielearn/formatter';
import { html, unsafeHtml } from '@prairielearn/html';
import { markdownToHtml } from '@prairielearn/markdown';

import { NotebookPreviewModal } from '../../../components/NotebookPreviewModal.js';
import { PageLayout } from '../../../components/PageLayout.js';
import {
  SubmissionFileDownloads,
  getAnnotationLinks,
} from '../../../components/SubmissionFiles.js';
import { mathjaxTags } from '../../../lib/assets.js';
import { features } from '../../../lib/features/index.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import {
  type ManualGradePublication,
  type PublishedManualGrade,
  listManualGradingHistory,
} from '../../../models/manual-grading-publication.js';

import { pointsValue } from './utils/gradingPanelState.js';

function rubricHistory(rubric: NonNullable<PublishedManualGrade['rubric']>) {
  return html`
    <h4 class="h6 mt-3">Rubric</h4>
    <p class="small text-body-secondary mb-1">
      Starting points ${rubric.startingPoints} · Adjustment ${rubric.adjustmentPoints} ·
      ${rubric.replaceAutoPoints ? 'Total' : 'Manual'} points ${pointsValue(rubric.computedPoints)}
    </p>
    <ul class="list-group list-group-flush">
      ${rubric.items.map(
        (item) => html`
          <li class="list-group-item px-0 d-flex align-items-baseline gap-2">
            <span class="badge ${item.applied ? 'text-bg-primary' : 'text-bg-light'}">
              ${item.applied ? 'Applied' : 'Not applied'}
            </span>
            <div class="flex-grow-1 text-break">
              ${unsafeHtml(markdownToHtml(item.description, { inline: true }))}
              ${item.explanation ? html`<div class="markdown-body small">${unsafeHtml(markdownToHtml(item.explanation))}</div>` : ''}
            </div>
            <span class="text-nowrap">${item.points} pts</span>
          </li>
        `,
      )}
    </ul>
  `;
}

function publicationDetails(publication: ManualGradePublication) {
  const { grade, legacy } = publication;
  const feedback = grade?.feedback ?? legacy?.feedback;
  return html`
    ${
      grade
        ? html`
            <div class="d-flex flex-wrap gap-3 small">
              <span>Manual ${pointsValue(grade.manualPoints)} / ${grade.maxManualPoints}</span>
              <span>Automatic ${pointsValue(grade.autoPoints)} / ${grade.maxAutoPoints}</span>
            </div>
          `
        : html`
            <p class="small text-body-secondary">
              This grade has an incomplete record. Only the values saved at the time are shown.
            </p>
            <div class="d-flex flex-wrap gap-3 small">
              ${legacy?.manualPoints != null ? html`<span>Manual points ${pointsValue(legacy.manualPoints)}</span>` : ''}
              ${legacy?.autoPoints != null ? html`<span>Automatic points ${pointsValue(legacy.autoPoints)}</span>` : ''}
              ${legacy?.score != null ? html`<span>Score ${pointsValue(legacy.score * 100)}%</span>` : ''}
            </div>
          `
    }
    ${
      feedback
        ? html`
            <h4 class="h6 mt-3">Written feedback</h4>
            <div class="markdown-body text-break">${unsafeHtml(markdownToHtml(feedback))}</div>
          `
        : ''
    }
    ${grade?.rubric ? rubricHistory(grade.rubric) : ''}
  `;
}

export const gradingHistory = typedAsyncHandler<'instructor-instance-question'>(
  async (req, res) => {
    if (!(await features.enabledFromLocals('manual-grading-drafts', res.locals))) {
      throw new HttpStatusError(404, 'Grading history not found.');
    }
    const { course_instance, instance_question, question, urlPrefix } = res.locals;
    const attempts = await listManualGradingHistory({ instanceQuestionId: instance_question.id });
    const canViewAnnotations = await features.enabledFromLocals(
      'submission-file-annotations',
      res.locals,
    );
    const date = (value: Date) => formatDateYMDHM(value, course_instance.display_timezone);
    res.set('Cache-Control', 'private, no-store');
    res.send(
      PageLayout({
        resLocals: { ...res.locals, instance_question_info: undefined },
        pageTitle: 'Grading history',
        navContext: { type: 'instructor', page: 'assessment', subPage: 'manual_grading' },
        headContent: mathjaxTags(),
        preContent: NotebookPreviewModal(),
        content: html`
          <a href="${req.baseUrl}">Back to manual grading</a>
          <h1 class="h3 mt-3">Grading history</h1>
          <p class="text-body-secondary">
            ${question.title} · ${res.locals.assessment_instance_label} · Read only
          </p>
          ${attempts.map(
            ({ submissionId, submittedAt, fileNames, publications }, index) =>
              html` <section class="card mb-4" aria-labelledby="attempt-${submissionId}">
                <div class="card-header d-flex gap-2 flex-wrap align-items-center">
                  <h2 class="h5 mb-0" id="attempt-${submissionId}">
                    Submission ${attempts.length - index}
                  </h2>
                  ${index === 0 ? html`<span class="badge text-bg-secondary">Latest</span>` : ''}
                  <span class="ms-auto small">${date(submittedAt)}</span>
                </div>
                ${
                  fileNames.length
                    ? html`<div class="card-body">
                        <h3 class="h6">Original files</h3>
                        ${SubmissionFileDownloads({
                          fileNames,
                          urlPrefix,
                          instanceQuestionId: instance_question.id,
                          submissionId,
                        })}
                      </div>`
                    : ''
                }
                ${
                  publications.length
                    ? publications.map(
                        (publication, i) =>
                          html` <details
                            id="publication-${publication.gradingJobId}"
                            class="card-body border-top"
                            open
                          >
                            <summary>
                              <h3 class="d-inline fs-6 fw-semibold">
                                <span>Grade ${publications.length - i}</span>
                                ${publication.grade ? html`<span class="ms-2">${pointsValue(publication.grade.points)} / ${publication.grade.maxPoints} points</span>` : ''}
                                <span class="ms-2 small fw-normal text-body-secondary">
                                  ${publication.graderName} · ${date(publication.gradedAt)}
                                </span>
                              </h3>
                            </summary>
                            <div class="mt-2">
                              ${publicationDetails(publication)}
                              ${
                                canViewAnnotations && publication.files.length
                                  ? html`
                                      <h4 class="h6 mt-3">Annotated files</h4>
                                      <ul class="list-unstyled mb-0">
                                        ${getAnnotationLinks(publication.files, {
                                          instanceQuestionUrl: req.baseUrl,
                                          submissionId,
                                          gradingJobId: publication.gradingJobId,
                                        }).map(
                                          ({ label, href }) =>
                                            html`<li>
                                              <a class="text-break" href="${href}"
                                                >View annotations on ${label}</a
                                              >
                                            </li>`,
                                        )}
                                      </ul>
                                    `
                                  : ''
                              }
                            </div>
                          </details>`,
                      )
                    : html`<p class="card-body mb-0 text-body-secondary">
                        This submission has not been graded manually.
                      </p>`
                }
              </section>`,
          )}
        `,
      }),
    );
  },
);
