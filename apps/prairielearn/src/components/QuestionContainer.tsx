import { EncodedData } from '@prairielearn/browser-utils';
import { formatDate } from '@prairielearn/formatter';
import { type HtmlValue, escapeHtml, html, unsafeHtml } from '@prairielearn/html';
import { run } from '@prairielearn/run';

import type {
  CounterClockwiseRotationDegrees,
  InstanceQuestionAIGradingInfo,
} from '../ee/lib/ai-grading/types.js';
import { formatStudentQuestionTitle } from '../lib/assessment.shared.js';
import { ansiToHtml } from '../lib/chalk.js';
import { config } from '../lib/config.js';
import { type CopyTarget, type QuestionReuseOptions } from '../lib/copy-content.js';
import type {
  AssessmentQuestion,
  Course,
  CourseInstance,
  GroupConfig,
  InstanceQuestion,
  Question,
  User,
  Variant,
} from '../lib/db-types.js';
import { type GroupInfo, getRoleNamesForUser } from '../lib/groups.shared.js';
import { idsEqual } from '../lib/id.js';
import { issueMailtoLink } from '../lib/issues.shared.js';
import type { IssueRenderData } from '../lib/question-render.types.js';
import type { UntypedResLocals } from '../lib/res-locals.types.js';
import type { SimpleVariantWithScore } from '../models/variant.js';

import { AiGradingHtmlPreview } from './AiGradingHtmlPreview.js';
import { Modal } from './Modal.js';
import type { QuestionContext, QuestionRenderContext } from './QuestionContainer.types.js';
import { SubmissionPanel, type SubmissionSummary } from './SubmissionPanel.js';

// Only shows this many recent submissions by default
const MAX_TOP_RECENTS = 3;

export function QuestionContainer({
  resLocals,
  questionContext,
  questionNumber,
  questionRenderContext,
  showFooter = true,
  manualGradingPreviewUrl,
  aiGradingPreviewUrl,
  renderSubmissionSearchParams,
  questionCopyTargets = null,
  questionDetails,
  reuseOptions,
  aiGradingInfo,
}: {
  resLocals: UntypedResLocals;
  questionContext: QuestionContext;
  questionNumber?: string;
  questionRenderContext?: QuestionRenderContext;
  showFooter?: boolean;
  manualGradingPreviewUrl?: string;
  aiGradingPreviewUrl?: string;
  renderSubmissionSearchParams?: URLSearchParams;
  questionCopyTargets?: CopyTarget[] | null;
  questionDetails?: HtmlValue;
  reuseOptions?: QuestionReuseOptions;
  aiGradingInfo?: InstanceQuestionAIGradingInfo;
}) {
  const {
    question,
    issues,
    variant,
    variantToken,
    questionJsonBase64,
    course,
    course_instance,
    authz_data,
    is_administrator,
    submissions,
    submissionHtmls,
    answerHtml,
  } = resLocals;

  const isAiGradingPreview = questionRenderContext === 'ai_grading';
  // The AI grader always receives the answer when it is non-blank, regardless of `showCorrectAnswer`.
  const answerVisible = isAiGradingPreview ? !!answerHtml.trim() : resLocals.showCorrectAnswer;
  const answerBody = isAiGradingPreview
    ? AiGradingHtmlPreview(answerHtml.trim())
    : unsafeHtml(answerHtml);

  return html`
    <div
      class="question-container mb-4"
      data-grading-method="${question.grading_method}"
      data-variant-id="${variant.id}"
      data-variant-token="${variantToken}"
      data-workspace-id="${variant.workspace_id}"
    >
      ${
        question.type !== 'Freeform'
          ? html`<div hidden class="question-data">${questionJsonBase64}</div>`
          : ''
      }
      ${issues.map((issue: IssueRenderData) =>
        IssuePanel({ issue, course, course_instance, authz_data, is_administrator }),
      )}
      ${
        question.type === 'Freeform'
          ? html`
              <form class="question-form" name="question-form" method="POST" autocomplete="off">
                ${QuestionPanel({
                  resLocals,
                  questionContext,
                  questionNumber,
                  questionRenderContext,
                  showFooter,
                  manualGradingPreviewUrl,
                  aiGradingPreviewUrl,
                  questionCopyTargets,
                  reuseOptions,
                  questionDetails,
                })}
              </form>
            `
          : QuestionPanel({
              resLocals,
              showFooter,
              questionContext,
              questionNumber,
              questionDetails,
              reuseOptions,
            })
      }
      ${
        // The AI grader omits a blank answer, so the preview omits the card entirely.
        !isAiGradingPreview || answerVisible
          ? html`
              <div class="card mb-3 grading-block${answerVisible ? '' : ' d-none'}">
                <div class="card-header bg-secondary text-white">
                  <h2>Correct answer</h2>
                </div>
                <div class="card-body overflow-x-auto answer-body">
                  ${answerVisible ? answerBody : ''}
                </div>
              </div>
            `
          : ''
      }
      ${
        ['instructor', 'manual_grading'].includes(questionContext)
          ? html`
              <div class="js-ai-grading-explanation-slot">
                ${
                  aiGradingInfo
                    ? AIGradingExplanation({
                        model: aiGradingInfo.model,
                        explanation: aiGradingInfo.explanation,
                        hasImage: aiGradingInfo.hasImage,
                        rotationCorrectionDegrees: aiGradingInfo.rotationCorrectionDegrees,
                      })
                    : ''
                }
              </div>
              <div class="js-ai-grading-prompt-slot">
                ${aiGradingInfo?.prompt ? AIGradingPrompt({ prompt: aiGradingInfo.prompt }) : ''}
              </div>
            `
          : ''
      }
      ${
        submissions.length > 0
          ? html`
              ${SubmissionList({
                resLocals,
                questionContext,
                questionRenderContext,
                submissions: submissions.slice(0, MAX_TOP_RECENTS),
                submissionHtmls,
                submissionCount: submissions.length,
                renderSubmissionSearchParams,
              })}
              ${
                submissions.length > MAX_TOP_RECENTS
                  ? html`
                      <div class="mb-3 d-flex justify-content-center">
                        <button
                          class="btn btn-outline-secondary btn-sm show-hide-btn collapsed"
                          type="button"
                          data-bs-toggle="collapse"
                          data-bs-target="#more-submissions-collapser"
                          aria-expanded="false"
                          aria-controls="more-submissions-collapser"
                        >
                          Show/hide older submissions
                          <i class="fa fa-angle-up ms-1 expand-icon"></i>
                        </button>
                      </div>

                      <div id="more-submissions-collapser" class="collapse">
                        ${SubmissionList({
                          resLocals,
                          questionContext,
                          questionRenderContext,
                          submissions: submissions.slice(MAX_TOP_RECENTS),
                          submissionHtmls: submissionHtmls.slice(MAX_TOP_RECENTS),
                          submissionCount: submissions.length,
                          renderSubmissionSearchParams,
                        })}
                      </div>
                    `
                  : ''
              }
            `
          : ''
      }
      ${CopyQuestionModal({ resLocals, questionCopyTargets, reuseOptions })}
    </div>
  `;
}

export function AIGradingPrompt({ prompt }: { prompt: string }) {
  return html`
    <div class="card mb-3 grading-block">
      <div
        class="card-header collapsible-card-header bg-secondary text-white d-flex align-items-center"
      >
        <h2>AI grading prompt</h2>
        <button
          type="button"
          class="expand-icon-container btn btn-outline-light btn-sm text-nowrap ms-auto collapsed"
          data-bs-toggle="collapse"
          data-bs-target="#ai-grading-prompt-body"
          aria-expanded="false"
          aria-controls="ai-grading-prompt-body"
        >
          <i class="fa fa-angle-up ms-1 expand-icon"></i>
        </button>
      </div>
      <div
        class="card-body collapse js-submission-body js-collapsible-card-body"
        id="ai-grading-prompt-body"
      >
        <h5 class="card-title">Raw prompt</h5>
        <pre class="mb-0"><code>${prompt}</code></pre>
      </div>
    </div>
  `;
}

// Matches CommonMark-style code fence lines: 0-3 leading spaces, 3+ backticks
// or tildes, and the remainder of the line (info string or trailing whitespace).
const CODE_FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm;

/**
 * Renders an AI grading explanation as plain text while wrapping fenced code
 * blocks in `.mathjax_ignore` so paired `$` signs (e.g., shell prompts or
 * variables) aren't parsed as LaTeX inside `<pre class="mathjax_process">`.
 */
function renderAiGradingExplanationText(explanation: string) {
  const parts: HtmlValue[] = [];
  let openFence: { char: string; length: number; start: number } | null = null;
  let plainTextStart = 0;

  for (const match of explanation.matchAll(CODE_FENCE_LINE_RE)) {
    const [, delimiter, restOfLine] = match;

    if (openFence === null) {
      // In CommonMark, a backtick fence's info string cannot contain backticks
      // (so a single-line inline code span like ```foo``` does not open a fence).
      if (delimiter[0] === '`' && restOfLine.includes('`')) continue;

      if (match.index > plainTextStart) {
        parts.push(explanation.slice(plainTextStart, match.index));
      }
      openFence = { char: delimiter[0], length: delimiter.length, start: match.index };
    } else {
      // A closing fence must use the same character, be at least as long as the
      // opening fence, and contain only optional trailing spaces/tabs.
      const isClosingFence =
        delimiter[0] === openFence.char &&
        delimiter.length >= openFence.length &&
        /^[ \t]*$/.test(restOfLine);
      if (!isClosingFence) continue;

      const fenceEnd = match.index + match[0].length;
      parts.push(
        html`<span class="mathjax_ignore">${explanation.slice(openFence.start, fenceEnd)}</span>`,
      );
      plainTextStart = fenceEnd;
      openFence = null;
    }
  }

  if (openFence !== null) {
    // Unclosed fences extend to the end of the explanation.
    parts.push(html`<span class="mathjax_ignore">${explanation.slice(openFence.start)}</span>`);
  } else if (plainTextStart < explanation.length) {
    parts.push(explanation.slice(plainTextStart));
  }

  return html`${parts}`;
}

export function AIGradingExplanation({
  model,
  explanation,
  hasImage,
  rotationCorrectionDegrees,
}: {
  model: InstanceQuestionAIGradingInfo['model'];
  explanation: string | null;
  hasImage: boolean;
  rotationCorrectionDegrees: Record<string, CounterClockwiseRotationDegrees> | null;
}) {
  const rotationCorrectionApplied =
    rotationCorrectionDegrees && Object.keys(rotationCorrectionDegrees).length > 0;

  return html`
    <div
      id="ai-grading-explanation"
      class="card mb-3 grading-block"
      style="scroll-margin-top: 10px;"
    >
      <div
        class="card-header collapsible-card-header bg-secondary text-white d-flex align-items-center"
      >
        <h2>AI grading explanation</h2>
        <button
          type="button"
          class="expand-icon-container btn btn-outline-light btn-sm text-nowrap ms-auto flex-shrink-0"
          data-bs-toggle="collapse"
          data-bs-target="#ai-grading-explanation-body"
          aria-expanded="true"
          aria-controls="ai-grading-explanation-body"
        >
          <i class="fa fa-angle-up ms-1 expand-icon"></i>
        </button>
      </div>
      <div
        class="js-submission-body js-collapsible-card-body show"
        id="ai-grading-explanation-body"
      >
        <div class="card-body">
          ${
            hasImage && rotationCorrectionApplied
              ? html`<div class="alert alert-warning mb-3" role="alert">
                  <p>
                    One or more images were uploaded in a rotated state by the student (this was an
                    error by the student). The system corrected their rotation prior to AI grading.
                  </p>
                  <div class="card table-responsive mb-0" style="max-width: 800px;">
                    <table class="table table-sm mb-0">
                      <thead class="table-light">
                        <tr>
                          <th class="text-nowrap">Filename</th>
                          <th class="text-nowrap">Correction (counterclockwise)</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${Object.entries(rotationCorrectionDegrees).map(
                          ([filename, degrees]) => html`
                            <tr>
                              <td class="text-nowrap"><code>${filename}</code></td>
                              <td>${degrees}&deg;</td>
                            </tr>
                          `,
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>`
              : ''
          }
          ${
            explanation
              ? html`
                  <pre class="mb-0 overflow-visible mathjax_process" style="white-space: pre-wrap;">
${renderAiGradingExplanationText(explanation)}
</pre>
                `
              : ''
          }
        </div>
        <div class="card-footer small text-body-secondary">
          ${
            model
              ? html`Graded with <span class="font-monospace text-break">${model}</span>`
              : 'Model not recorded'
          }
        </div>
      </div>
    </div>
  `;
}

function IssuePanel({
  issue,
  course,
  course_instance,
  authz_data,
  is_administrator,
}: {
  issue: IssueRenderData;
  course: Course;
  course_instance?: CourseInstance;
  authz_data: Record<string, any>;
  is_administrator: boolean;
}) {
  // There are three situations in which the issue need not be anonymized:
  //
  //  1) The issue is not associated with a course instance. The only way
  //     for a user to generate an issue that is not associated with a course
  //     instance is if they are an instructor, so there are no student data
  //     to be protected in this case.
  //
  //  2) We are accessing this page through a course instance, the issue is
  //     associated with the same course instance, and the user has student
  //     data view access.
  //
  // Otherwise, all issues must be anonymized.
  const showUserName =
    !issue.course_instance_id ||
    (course_instance &&
      idsEqual(course_instance.id, issue.course_instance_id) &&
      authz_data.has_course_instance_permission_view);

  const mailtoLink = issueMailtoLink(issue);
  const userUid = issue.user_uid || '-';
  const userUidLink = mailtoLink ? html`<a href="${mailtoLink}">${userUid}</a>` : userUid;

  return html`
    <div class="card mb-3">
      <div
        class="card-header ${issue.open === true ? 'bg-danger' : 'bg-secondary'} text-white d-flex flex-wrap align-items-center justify-content-between gap-2"
      >
        ${issue.manually_reported ? 'Manually reported issue' : 'Issue'}
        <span class="badge text-bg-light"
          >${issue.open === null ? 'Unknown' : issue.open ? 'Open' : 'Closed'}</span
        >
      </div>

      <div class="table-responsive">
        <table
          class="table table-sm table-hover two-column-description"
          aria-label="Issue information"
        >
          <tbody>
            ${
              showUserName
                ? html`
                    ${
                      issue.user_id != null
                        ? html`
                            <tr>
                              <th>User:</th>
                              <td>${issue.user_name || '-'} (${userUidLink})</td>
                            </tr>
                          `
                        : ''
                    }
                    <tr>
                      <th>Student message:</th>
                      <td style="white-space: pre-wrap;">${issue.student_message}</td>
                    </tr>
                    <tr>
                      <th>Instructor message:</th>
                      <td>${issue.instructor_message}</td>
                    </tr>
                  `
                : authz_data.has_course_permission_preview
                  ? html`
                      <tr>
                        <th>Student message:</th>
                        <td style="white-space: pre-wrap;">${issue.student_message}</td>
                      </tr>
                      <tr>
                        <th>Instructor message:</th>
                        <td>${issue.instructor_message}</td>
                      </tr>
                    `
                  : html`
                      <tr>
                        <th>Message:</th>
                        <td style="white-space: pre-wrap;">${issue.student_message}</td>
                      </tr>
                    `
            }
            <tr>
              <th>ID:</th>
              <td>${issue.id}</td>
            </tr>
            <tr>
              <th>Date:</th>
              <td>
                ${formatDate(
                  issue.date!,
                  course_instance?.display_timezone ?? course.display_timezone,
                )}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      ${
        config.devMode || authz_data.has_course_permission_view
          ? html`
              <ul
                class="list-group list-group-flush border-top"
                style="--bs-list-group-item-padding-x: 1.25rem; --bs-list-group-item-padding-y: 0.25rem;"
              >
                ${
                  issue.system_data?.courseErrData
                    ? html`
                        <li class="list-group-item">
                          <p class="mb-2"><strong>Console log:</strong></p>
                          <pre
                            class="bg-dark text-white rounded p-3 mb-0"
                            style="max-height: 60vh;"
                          >
${unsafeHtml(ansiToHtml(issue.system_data.courseErrData.outputBoth))}</pre>
                        </li>
                      `
                    : ''
                }
                ${IssueDataCollapse({
                  label: 'Associated data',
                  collapseId: `issue-course-data-${issue.id}`,
                  data: issue.course_data,
                })}
                ${
                  is_administrator
                    ? IssueDataCollapse({
                        label: 'System data',
                        collapseId: `issue-system-data-${issue.id}`,
                        data: issue.system_data,
                      })
                    : ''
                }
              </ul>
            `
          : ''
      }
    </div>
  `;
}

function IssueDataCollapse({
  label,
  collapseId,
  data,
}: {
  label: string;
  collapseId: string;
  data: unknown;
}) {
  return html`
    <li class="list-group-item">
      <p class="mb-0">
        <strong>${label}:</strong>
        <button
          type="button"
          class="btn btn-xs btn-secondary"
          data-bs-toggle="collapse"
          href="#${collapseId}"
          aria-expanded="false"
          aria-controls="${collapseId}"
        >
          Show/hide
        </button>
      </p>
      <div class="collapse" id="${collapseId}">
        <pre class="bg-dark text-white rounded p-3 mt-2 mb-0" style="max-height: 60vh;">
${JSON.stringify(data, null, '    ')}</pre>
      </div>
    </li>
  `;
}

export function QuestionTitle({
  questionContext,
  question,
  questionNumber,
  showQuestionTitles,
}: {
  questionContext: QuestionContext;
  question: Question;
  questionNumber: string;
  showQuestionTitles?: boolean;
}): HtmlValue {
  const hasTitle = !!question.title?.trim();

  if (questionContext === 'student_homework') {
    return formatStudentQuestionTitle({
      assessmentType: 'Homework',
      questionNumber,
      questionTitle: question.title,
      showQuestionTitles,
    });
  }

  if (questionContext === 'student_exam') {
    return formatStudentQuestionTitle({
      assessmentType: 'Exam',
      questionNumber,
      questionTitle: question.title,
      showQuestionTitles,
    });
  }

  return hasTitle ? question.title : html`<span class="font-monospace">${question.qid}</span>`;
}

interface QuestionFooterResLocals {
  showSaveButton: boolean;
  showGradeButton: boolean;
  disableSaveButton: boolean;
  disableGradeButton: boolean;
  showNewVariantButton: boolean;
  showTryAgainButton: boolean;
  hasAttemptsOtherVariants: boolean;
  variantAttemptsLeft: number;
  variantAttemptsTotal: number;
  newVariantUrl: string;
  tryAgainUrl: string;
  question: Question;
  variant: Variant;
  instance_question: InstanceQuestion | null;
  assessment_question: AssessmentQuestion | null;
  instance_question_info: Record<string, any>;
  authz_result: Record<string, any> | null;
  allowGradeLeftMs: number;
  group_config: GroupConfig | null;
  group_info: GroupInfo | null;
  group_role_permissions: {
    can_view: boolean;
    can_submit: boolean;
  } | null;
  user: User;
  __csrf_token: string;
}

function QuestionFooter({
  resLocals,
  questionContext,
}: {
  resLocals: QuestionFooterResLocals;
  questionContext: QuestionContext;
}) {
  if (resLocals.question.type === 'Freeform') {
    return html`
      <div class="card-footer" id="question-panel-footer">
        <input
          type="hidden"
          name="__csrf_token"
          value="${resLocals.__csrf_token}"
          data-skip-unload-check="true"
        />
        ${QuestionFooterContent({ resLocals, questionContext })}
      </div>
    `;
  } else {
    return html`
      <div class="card-footer" id="question-panel-footer">
        <form class="question-form" name="question-form" method="POST">
          <input
            type="hidden"
            name="__csrf_token"
            value="${resLocals.__csrf_token}"
            data-skip-unload-check="true"
          />
          ${QuestionFooterContent({ resLocals, questionContext })}
        </form>
      </div>
    `;
  }
}

export function QuestionFooterContent({
  resLocals,
  questionContext,
}: {
  resLocals: Omit<QuestionFooterResLocals, '__csrf_token'>;
  questionContext: QuestionContext;
}) {
  const {
    showSaveButton,
    showGradeButton,
    disableSaveButton,
    disableGradeButton,
    showNewVariantButton,
    showTryAgainButton,
    hasAttemptsOtherVariants,
    variantAttemptsLeft,
    variantAttemptsTotal,
    newVariantUrl,
    tryAgainUrl,
    question,
    variant,
    instance_question,
    assessment_question,
    instance_question_info,
    authz_result,
    allowGradeLeftMs,
    group_config,
    group_info,
    group_role_permissions,
    user,
  } = resLocals;

  const contents = run(() => {
    if (questionContext === 'student_exam' && variantAttemptsLeft === 0) {
      return 'This question is complete and cannot be answered again.';
    }

    if (authz_result?.authorized_edit === false) {
      return html`<div class="alert alert-warning mb-0" role="alert">
        You are viewing the question instance of a different user and so are not authorized to save
        answers, to submit answers for grading, or to try a new variant of this same question.
      </div>`;
    }

    return html`
      <div class="row">
        <div class="col d-flex justify-content-between flex-wrap gap-2">
          <span class="d-flex align-items-center">
            ${
              showSaveButton
                ? html`
                    <button
                      type="submit"
                      class="btn btn-info question-save disable-on-submit order-2"
                      ${disableSaveButton ? 'disabled' : ''}
                      ${question.type === 'Freeform' ? html`name="__action" value="save"` : ''}
                    >
                      ${showGradeButton ? 'Save only' : 'Save'}
                    </button>
                  `
                : ''
            }
            ${
              showGradeButton
                ? html`
                    <button
                      type="submit"
                      class="btn btn-primary question-grade disable-on-submit order-1 me-1"
                      ${disableGradeButton ? 'disabled' : ''}
                      ${question.type === 'Freeform' ? html`name="__action" value="grade"` : ''}
                    >
                      Save &amp; Grade
                      ${
                        variantAttemptsTotal > 0
                          ? variantAttemptsLeft > 1
                            ? html`
                                <small class="fst-italic ms-2">
                                  ${variantAttemptsLeft} attempts left
                                </small>
                              `
                            : variantAttemptsLeft === 1 && variantAttemptsTotal > 1
                              ? html`<small class="fst-italic ms-2">Last attempt</small>`
                              : variantAttemptsLeft === 1
                                ? html`<small class="fst-italic ms-2">Single attempt</small>`
                                : ''
                          : questionContext === 'student_homework'
                            ? html`<small class="fst-italic ms-2">Unlimited attempts</small>`
                            : ''
                      }
                    </button>
                  `
                : ''
            }
            ${
              group_config?.has_roles && !group_role_permissions?.can_submit && group_info
                ? html`
                    <button
                      type="button"
                      class="btn btn-xs btn-ghost me-1"
                      data-bs-toggle="popover"
                      data-bs-content="Your group role (${getRoleNamesForUser(
                        group_info,
                        user,
                      ).join(', ')}) is not allowed to submit this question."
                      aria-label="Submission blocked"
                    >
                      <i class="fa fa-lock" aria-hidden="true"></i>
                    </button>
                  `
                : ''
            }
          </span>
          <div class="d-flex">
            ${
              question.type === 'Freeform'
                ? html`
                    <input
                      type="hidden"
                      name="__variant_id"
                      value="${variant.id}"
                      data-skip-unload-check="true"
                    />
                  `
                : html`
                    <input
                      type="hidden"
                      name="postData"
                      class="postData"
                      data-deferred-initial-value="true"
                    />
                    <input type="hidden" name="__action" class="__action" />
                  `
            }
            ${
              showNewVariantButton
                ? html`
                    <a
                      href="${newVariantUrl}"
                      class="btn btn-primary disable-on-click ms-1 js-new-variant-button"
                    >
                      New variant
                    </a>
                  `
                : showTryAgainButton
                  ? html`
                      <a href="${tryAgainUrl}" class="btn btn-primary disable-on-click ms-1">
                        ${
                          instance_question_info.previous_variants?.some(
                            (variant: SimpleVariantWithScore) => variant.open,
                          )
                            ? 'Go to latest variant'
                            : 'Try a new variant'
                        }
                      </a>
                    `
                  : hasAttemptsOtherVariants
                    ? html`
                        <small class="fst-italic align-self-center">
                          Additional attempts available with new variants
                        </small>
                        <button
                          type="button"
                          class="btn btn-xs btn-ghost align-self-center ms-1"
                          data-bs-toggle="popover"
                          data-bs-container="body"
                          data-bs-html="true"
                          data-bs-title="Explanation of new variants"
                          data-bs-content="${escapeHtml(
                            NewVariantInfo({ variantAttemptsLeft, variantAttemptsTotal }),
                          )}"
                          data-bs-placement="auto"
                        >
                          <i class="fa fa-question-circle" aria-hidden="true"></i>
                        </button>
                      `
                    : ''
            }
            <div class="d-flex flex-column">
              ${AvailablePointsNotes({ questionContext, instance_question, assessment_question })}
              ${
                assessment_question == null || assessment_question.allow_real_time_grading
                  ? ''
                  : html`
                      <small class="fst-italic text-end">
                        This question will be graded after the assessment is finished
                      </small>
                    `
              }
            </div>
          </div>
        </div>
      </div>
      ${SubmitRateFooter({
        questionContext,
        showGradeButton,
        assessment_question,
        allowGradeLeftMs,
      })}
    `;
  });

  return html`<div id="question-panel-footer-content">${contents}</div>`;
}

function SubmitRateFooter({
  questionContext,
  showGradeButton,
  assessment_question,
  allowGradeLeftMs,
}: {
  questionContext: QuestionContext;
  showGradeButton: boolean;
  assessment_question: AssessmentQuestion | null;
  allowGradeLeftMs: number;
}) {
  if (!showGradeButton || !assessment_question?.grade_rate_minutes) return '';
  const popoverContent = html`
    <p>
      Once you have clicked <strong>Save &amp; Grade</strong>, you will need to wait
      ${assessment_question.grade_rate_minutes}
      ${assessment_question.grade_rate_minutes > 1 ? 'minutes' : 'minute'} before you can grade
      again.
    </p>
    <p>
      You can still save your answer as frequently as you like.
      ${
        questionContext === 'student_exam'
          ? 'If your assessment ends before your last saved answer is graded, it will be automatically graded for you.'
          : ''
      }
    </p>
  `;
  return html`
    <div class="row">
      <div class="col d-flex justify-content-between">
        <span class="d-flex">
          ${
            allowGradeLeftMs > 0
              ? html`
                  <small class="fst-italic ms-2 mt-1 submission-suspended-msg">
                    Grading possible in <span id="submission-suspended-display"></span>
                    <div id="submission-suspended-progress" class="border border-info"></div>
                  </small>
                  ${EncodedData(
                    {
                      serverTimeLimitMS: assessment_question.grade_rate_minutes * 60 * 1000,
                      serverRemainingMS: allowGradeLeftMs,
                    },
                    'submission-suspended-data',
                  )}
                `
              : ''
          }
        </span>
        <span class="d-flex align-self-center">
          <small class="fst-italic">
            Can only be graded once every ${assessment_question.grade_rate_minutes}
            ${assessment_question.grade_rate_minutes > 1 ? 'minutes' : 'minute'}
          </small>
          <button
            type="button"
            class="btn btn-xs btn-ghost"
            data-bs-toggle="popover"
            data-bs-container="body"
            data-bs-html="true"
            data-bs-title="Explanation of grading rate limits"
            data-bs-content="${escapeHtml(popoverContent)}"
            data-bs-placement="auto"
          >
            <i class="fa fa-question-circle" aria-hidden="true"></i>
          </button>
        </span>
      </div>
    </div>
  `;
}

function NewVariantInfo({
  variantAttemptsLeft,
  variantAttemptsTotal,
}: {
  variantAttemptsLeft: number;
  variantAttemptsTotal: number;
}) {
  return html`
    <p>
      This question allows you to try multiple variants. Each of these variants is equivalent to the
      question you have been presented with, but may include changes in input values, parameters,
      and other settings. Although
      ${
        variantAttemptsLeft > 1
          ? `you have ${variantAttemptsLeft} attempts left`
          : variantAttemptsTotal > 1
            ? 'this is your last attempt'
            : 'you have a single attempt'
      }
      with the current variant, you are allowed to try an unlimited number of other variants.
    </p>
  `;
}

function AvailablePointsNotes({
  questionContext,
  instance_question,
  assessment_question,
}: {
  questionContext: QuestionContext;
  instance_question: InstanceQuestion | null;
  assessment_question: AssessmentQuestion | null;
}) {
  if (questionContext !== 'student_exam' || !instance_question?.points_list) return '';

  const roundedPoints = instance_question.points_list.map((p: number) => Math.round(p * 100) / 100);
  const maxManualPoints = assessment_question?.max_manual_points ?? 0;
  const additional = instance_question.points === 0 ? '' : 'additional';
  const attemptSuffix = assessment_question?.allow_real_time_grading ? 'for this attempt' : '';

  return html`
    <small class="fst-italic text-end">
      ${
        roundedPoints[0] === 1
          ? `1 ${additional} point available ${attemptSuffix}`
          : `${roundedPoints[0]} ${additional} points available ${attemptSuffix}`
      }
      ${
        maxManualPoints > 0
          ? roundedPoints[0] > maxManualPoints
            ? html`&mdash; ${Math.round((roundedPoints[0] - maxManualPoints) * 100) / 100}
              auto-graded, ${maxManualPoints} manually graded`
            : html`&mdash; manually graded`
          : ''
      }
      ${
        roundedPoints.length === 2
          ? html`<br />(following attempt is worth: ${roundedPoints[1]})`
          : roundedPoints.length > 2
            ? html`<br />(following attempts are worth: ${roundedPoints.slice(1).join(', ')})`
            : ''
      }
    </small>
  `;
}

function QuestionPanel({
  resLocals,
  questionContext,
  questionNumber,
  questionRenderContext,
  showFooter,
  manualGradingPreviewUrl,
  aiGradingPreviewUrl,
  questionCopyTargets,
  questionDetails,
  reuseOptions,
}: {
  resLocals: UntypedResLocals;
  questionContext: QuestionContext;
  questionNumber?: string;
  questionRenderContext?: QuestionRenderContext;
  showFooter: boolean;
  manualGradingPreviewUrl?: string;
  aiGradingPreviewUrl?: string;
  questionCopyTargets?: CopyTarget[] | null;
  questionDetails?: HtmlValue;
  reuseOptions?: QuestionReuseOptions;
}) {
  const { question, questionHtml, course, instance_question_info } = resLocals;
  // Show even when questionCopyTargets is empty.
  // We'll show a CTA to request a course if the user isn't an editor of any course.

  const showCourseAction = reuseOptions
    ? reuseOptions.copy || reuseOptions.link
    : question.type === 'Freeform' &&
      questionCopyTargets != null &&
      (course.template_course ||
        (question.share_source_publicly && questionContext === 'public')) &&
      questionContext !== 'manual_grading';

  return html`
    <div class="card mb-3 question-block">
      <div class="card-header bg-primary text-white d-flex align-items-center gap-2">
        <h1>
          ${QuestionTitle({
            questionContext,
            question,
            questionNumber: questionNumber ?? instance_question_info?.question_number,
            // Student contexts honor the assessment setting; other contexts always render titles.
            showQuestionTitles:
              questionContext === 'student_exam' || questionContext === 'student_homework'
                ? !!resLocals.assessment?.show_question_titles
                : false,
          })}
        </h1>
        <div class="ms-auto d-flex flex-row gap-1">
          <div class="btn-group">
            ${
              showCourseAction
                ? html`
                    <button
                      class="btn btn-sm btn-outline-light text-nowrap"
                      type="button"
                      aria-label="${reuseOptions ? 'Add to course' : 'Copy question'}"
                      data-bs-toggle="modal"
                      data-bs-target="#copyQuestionModal"
                    >
                      ${
                        reuseOptions
                          ? 'Add to course'
                          : html`<i class="fa fa-clone" aria-hidden="true"></i>
                              <span class="d-none d-sm-inline">Copy question</span>`
                      }
                    </button>
                  `
                : ''
            }
            ${
              manualGradingPreviewUrl || aiGradingPreviewUrl
                ? html`
                    <div class="btn-group">
                      <button
                        class="btn btn-sm btn-outline-light dropdown-toggle"
                        type="button"
                        aria-expanded="false"
                        data-bs-toggle="dropdown"
                      >
                        View&hellip;
                      </button>
                      <ul class="dropdown-menu dropdown-menu-end">
                        ${
                          manualGradingPreviewUrl
                            ? html`
                                <li>
                                  <a class="dropdown-item" href="${manualGradingPreviewUrl}">
                                    Manual grading view
                                  </a>
                                </li>
                              `
                            : ''
                        }
                        ${
                          aiGradingPreviewUrl
                            ? html`
                                <li>
                                  <a class="dropdown-item" href="${aiGradingPreviewUrl}">
                                    AI grading view
                                  </a>
                                </li>
                              `
                            : ''
                        }
                      </ul>
                    </div>
                  `
                : ''
            }
          </div>
        </div>
      </div>
      ${questionDetails}
      <div class="card-body overflow-x-auto question-body">
        ${
          questionRenderContext === 'ai_grading'
            ? AiGradingHtmlPreview(questionHtml)
            : unsafeHtml(questionHtml)
        }
      </div>
      ${
        showFooter
          ? QuestionFooter({
              // TODO: propagate more precise types upwards.
              resLocals: resLocals as any,
              questionContext,
            })
          : ''
      }
    </div>
  `;
}

function SubmissionList({
  resLocals,
  questionContext,
  questionRenderContext,
  submissions,
  submissionHtmls,
  submissionCount,
  renderSubmissionSearchParams,
}: {
  resLocals: UntypedResLocals;
  questionContext: QuestionContext;
  questionRenderContext?: QuestionRenderContext;
  submissions: SubmissionSummary[];
  submissionHtmls: string[];
  submissionCount: number;
  renderSubmissionSearchParams?: URLSearchParams;
}) {
  return submissions.map((submission, idx) =>
    SubmissionPanel({
      questionContext,
      questionRenderContext,
      question: resLocals.question,
      assessment_question: resLocals.assessment_question,
      instance_question: resLocals.instance_question,
      variant_id: resLocals.variant.id,
      course_instance: resLocals.course_instance,
      course: resLocals.course,
      submission,
      submissionHtml: submissionHtmls[idx],
      submissionCount,
      rubric_data: resLocals.rubric_data,
      urlPrefix: resLocals.urlPrefix,
      renderSubmissionSearchParams,
    }),
  );
}

function CopyQuestionModal({
  questionCopyTargets,
  reuseOptions,
  resLocals,
}: {
  questionCopyTargets: CopyTarget[] | null;
  reuseOptions?: QuestionReuseOptions;
  resLocals: UntypedResLocals;
}) {
  const { question, course } = resLocals;
  if (!questionCopyTargets || (reuseOptions && !reuseOptions.copy && !reuseOptions.link)) return '';
  return Modal({
    id: 'copyQuestionModal',
    title: reuseOptions ? 'Add to course' : 'Copy question',
    form: questionCopyTargets.length > 0,
    formAction: questionCopyTargets.at(0)?.copy_url,
    formClass: 'js-copy-question-form',
    body:
      questionCopyTargets.length === 0
        ? html`
            <p>
              ${reuseOptions ? 'You need editor access to an eligible destination course.' : "You can't copy this question because you don't have editor permissions in any courses."}
              <a href="/pl/request_course">Request a course</a> if you don't have one already.
              Otherwise, contact the owner of the course you expected to have access to.
            </p>
          `
        : html`
            ${
              reuseOptions
                ? html`<label class="form-label" for="destination-course"
                    >Destination course</label
                  >`
                : html`<p>
                    This question can be copied to any course for which you have editor permissions.
                    Select one of your courses to copy this question.
                  </p>`
            }
            <select
              class="form-select"
              id="destination-course"
              name="to_course_id"
              required
              aria-label="Destination course"
            >
              ${questionCopyTargets.map(
                (course, index) => html`
                  <option
                    value="${course.id}"
                    data-csrf-token="${course.__csrf_token}"
                    data-copy-url="${course.copy_url}"
                    ${index === 0 ? 'selected' : ''}
                  >
                    ${course.short_name}
                  </option>
                `,
              )}
            </select>
            <input
              type="hidden"
              name="__csrf_token"
              value="${questionCopyTargets[0].__csrf_token}"
            />
            <input type="hidden" name="question_id" value="${question.id}" />
            <input type="hidden" name="course_id" value="${course.id}" />
            ${reuseOptions?.copy ? html`<p class="form-text mb-0">A copy can be edited in the destination course.</p>` : ''}
            ${reuseOptions?.link ? html`<p class="form-text mb-0">A link adds a preview of the original question to the destination course’s Questions page.</p>` : ''}
          `,
    footer: html`
      <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
      ${
        questionCopyTargets.length > 0 && (reuseOptions?.copy ?? true)
          ? html`
              <button type="submit" name="__action" value="copy_question" class="btn btn-primary">
                Copy question
              </button>
            `
          : ''
      }
      ${
        questionCopyTargets.length > 0 && reuseOptions?.link
          ? html`<button
              type="submit"
              name="__action"
              value="link_question"
              class="btn btn-primary"
              ${questionCopyTargets[0].id === course.id ? 'disabled' : ''}
            >
              Link question
            </button>`
          : ''
      }
    `,
  });
}
