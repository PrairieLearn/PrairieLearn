import { z } from 'zod';

import { formatDateYMDHM } from '@prairielearn/formatter';
import { html, unsafeHtml } from '@prairielearn/html';
import { markdownToHtml } from '@prairielearn/markdown';
import { renderHtml } from '@prairielearn/react';
import { hydrateHtml } from '@prairielearn/react/server';

import { InstructorInfoPanel } from '../../../components/InstructorInfoPanel.js';
import { NotebookPreviewModal } from '../../../components/NotebookPreviewModal.js';
import { PageLayout } from '../../../components/PageLayout.js';
import { PersonalNotesPanel } from '../../../components/PersonalNotesPanel.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { RubricSettings, getRubricExportFileName } from '../../../components/RubricSettings.js';
import type {
  AiGradingGeneralStats,
  InstanceQuestionAIGradingInfo,
} from '../../../ee/lib/ai-grading/types.js';
import {
  assetPath,
  compiledScriptTag,
  compiledStylesheetTag,
  nodeModulesAssetPath,
  pdfAnnotationAssets,
} from '../../../lib/assets.js';
import { StaffAssessmentQuestionSchema } from '../../../lib/client/safe-db-types.js';
import { getAssessmentManualGradingUrl } from '../../../lib/client/url.js';
import { GradingJobSchema, type InstanceQuestionGroup, type User } from '../../../lib/db-types.js';
import type { ManualGradingState } from '../../../lib/manual-grading-draft.js';
import { RubricGradingDataSchema } from '../../../lib/manualGrading.types.js';
import { safeMustacheRender } from '../../../lib/mustache.js';
import type { ResLocalsInstanceQuestionRender } from '../../../lib/question-render.types.js';
import type { ResLocalsForPage } from '../../../lib/res-locals.js';
import {
  INITIAL_SUBMISSION_FILE_COUNT,
  type SubmissionFileAnnotationVersion,
} from '../../../lib/submission-files.js';

import {
  InstanceQuestionAiGrade,
  type InstanceQuestionAiGradeProps,
} from './components/InstanceQuestionAiGrade.js';
import { InstanceQuestionGradingPanel } from './components/InstanceQuestionGradingPanel.js';
import type { InstanceQuestionGradingPanelProps } from './components/InstanceQuestionGradingPanel.types.js';
import { SubmissionFileGradingPanel } from './components/SubmissionFileGradingPanel.js';
import type { EditorFile } from './components/annotations/types.js';
import { getAnnotationRubric, getSubmittedGradingFiles } from './submission-file-grading.js';

export const GradingJobDataSchema = GradingJobSchema.extend({
  score_perc: z.number().nullable(),
  grader_name: z.string().nullable(),
  rubric_grading: RubricGradingDataSchema.nullish(),
});
export type GradingJobData = z.infer<typeof GradingJobDataSchema>;

export function buildInstanceQuestionGradingPanelProps({
  resLocals,
  context,
  graders = [],
  annotationVersions,
  draft,
  gradingJob,
  aiGradingInfo,
  aiGradingMode = false,
  selectedInstanceQuestionGroupId = null,
  instanceQuestionGroups = [],
  skipGradedSubmissions = false,
  showSubmissionsAssignedToMeOnly = false,
  gradedByHumanName = null,
  enableSingleKeyShortcuts,
}: {
  resLocals: ResLocalsForPage<'instance-question'> & ResLocalsInstanceQuestionRender;
  context: InstanceQuestionGradingPanelProps['context'];
  graders?: Pick<User, 'id' | 'name' | 'uid'>[];
  draft?: ManualGradingState;
  annotationVersions?: SubmissionFileAnnotationVersion[];
  gradingJob?: GradingJobData;
  aiGradingInfo?: InstanceQuestionAIGradingInfo;
  aiGradingMode?: boolean;
  selectedInstanceQuestionGroupId?: string | null;
  instanceQuestionGroups?: InstanceQuestionGroup[];
  skipGradedSubmissions?: boolean;
  showSubmissionsAssignedToMeOnly?: boolean;
  gradedByHumanName?: string | null;
  enableSingleKeyShortcuts: boolean;
}): InstanceQuestionGradingPanelProps {
  const submission = resLocals.submission;
  if (!submission) throw new Error('submission is missing');
  const rawRubricData = resLocals.rubric_data ?? null;

  const graderGuidelinesRendered = (() => {
    const graderGuidelines = rawRubricData?.rubric.grader_guidelines;
    if (!graderGuidelines) return null;
    const { rendered, error } = safeMustacheRender(graderGuidelines, {
      correct_answers: submission.true_answer ?? {},
      params: submission.params ?? {},
      submitted_answers: submission.submitted_answer,
    });
    const renderedHtml = markdownToHtml(rendered);
    if (!error) return renderedHtml;
    return (
      renderedHtml +
      html` <span class="text-danger small">(template error: ${error})</span>`.toString()
    );
  })();

  const answer = gradingJob ?? submission;
  const rawRubricGrading = answer.rubric_grading;
  const rubricGrading = rawRubricGrading
    ? {
        adjustPoints: rawRubricGrading.adjust_points,
        rubricItems: rawRubricGrading.rubric_items
          ? Object.fromEntries(
              Object.entries(rawRubricGrading.rubric_items).map(([id, item]) => [
                id,
                { score: item.score },
              ]),
            )
          : null,
      }
    : null;
  const scores = gradingJob ?? resLocals.instance_question;

  return {
    context,
    draft,
    disabled: context === 'existing' || !resLocals.authz_data.has_course_instance_permission_edit,
    aiGradingMode,
    assessmentQuestion: {
      maxAutoPoints: resLocals.assessment_question.max_auto_points ?? 0,
      maxManualPoints: resLocals.assessment_question.max_manual_points ?? 0,
      maxPoints: resLocals.assessment_question.max_points ?? 0,
    },
    instanceQuestion: {
      autoPoints: scores.auto_points ?? 0,
      manualPoints: scores.manual_points ?? 0,
      modifiedAt: resLocals.instance_question.modified_at.toISOString(),
    },
    submission: {
      feedback: answer.feedback?.manual?.toString() ?? '',
      id: submission.id,
      rubricGrading,
      annotationVersions,
    },
    graders: graders.map((grader) => ({
      id: grader.id,
      name: grader.name ?? grader.uid,
      uid: grader.uid,
    })),
    graderGuidelinesRendered,
    gradedByHumanName,
    aiGradingInfo: aiGradingInfo
      ? {
          selectedRubricItemIds: aiGradingInfo.selectedRubricItemIds,
          submissionManuallyGraded: aiGradingInfo.submissionManuallyGraded,
        }
      : null,
    openIssueIds: resLocals.issues.filter((issue) => issue.open).map((issue) => issue.id),
    rubricData: rawRubricData
      ? {
          maxExtraPoints: rawRubricData.rubric.max_extra_points,
          minPoints: rawRubricData.rubric.min_points,
          replaceAutoPoints: rawRubricData.rubric.replace_auto_points,
          startingPoints: rawRubricData.rubric.starting_points,
          annotationItems:
            context === 'main' && annotationVersions
              ? getAnnotationRubric(rawRubricData)
              : undefined,
          items: rawRubricData.rubric_items.map((item) => ({
            descriptionRendered: item.description_rendered ?? '',
            explanationRendered: item.explanation_rendered ?? '',
            graderNoteRendered: item.grader_note_rendered ?? '',
            id: item.rubric_item.id,
            keyBinding: item.rubric_item.key_binding,
            points: item.rubric_item.points,
          })),
        }
      : null,
    showInstanceQuestionGroup: aiGradingMode && instanceQuestionGroups.length > 0,
    instanceQuestionGroups: instanceQuestionGroups.map((group) => ({
      description: group.instance_question_group_description,
      id: group.id,
      name: group.instance_question_group_name,
    })),
    selectedInstanceQuestionGroupId,
    manualInstanceQuestionGroupUrl: `${getAssessmentManualGradingUrl({
      courseInstanceId: resLocals.course_instance.id,
      assessmentId: resLocals.assessment.id,
    })}/instance_question/${resLocals.instance_question.id}/manual_instance_question_group`,
    skipGradedSubmissions,
    showSubmissionsAssignedToMeOnly: resLocals.authz_data.has_course_instance_permission_edit
      ? showSubmissionsAssignedToMeOnly
      : false,
    skipText: context === 'existing' ? 'Accept existing score' : 'Next',
    enableSingleKeyShortcuts,
    csrfToken: resLocals.__csrf_token,
  };
}

export function InstanceQuestion({
  resLocals,
  search,
  historyEnabled,
  gradingPanelProps,
  trpcCsrfToken,
  conflict_grading_job,
  assignedGrader,
  lastGrader,
  aiGradingEnabled,
  aiGradingInfo,
  aiGradingStats,
  submissionCredits,
  instanceQuestionAiGradeProps,
  submissionFileGradingEnabled,
}: {
  search: string;
  historyEnabled: boolean;
  gradingPanelProps: InstanceQuestionGradingPanelProps;
  trpcCsrfToken: string;
  resLocals: ResLocalsForPage<'instance-question'> & ResLocalsInstanceQuestionRender;
  conflict_grading_job: GradingJobData | null;
  assignedGrader: User | null;
  lastGrader: User | null;
  aiGradingEnabled: boolean;
  aiGradingInfo?: InstanceQuestionAIGradingInfo;
  aiGradingStats: AiGradingGeneralStats | null;
  submissionCredits: number[];
  instanceQuestionAiGradeProps: InstanceQuestionAiGradeProps | null;
  submissionFileGradingEnabled: boolean;
}) {
  const {
    aiGradingMode,
    draft,
    enableSingleKeyShortcuts,
    skipGradedSubmissions,
    showSubmissionsAssignedToMeOnly,
  } = gradingPanelProps;
  const { __csrf_token, rubric_data } = resLocals;
  const gradingUrl = `${getAssessmentManualGradingUrl({
    courseInstanceId: resLocals.course_instance.id,
    assessmentId: resLocals.assessment.id,
  })}/instance_question/${resLocals.instance_question.id}`;
  const submittedFiles =
    submissionFileGradingEnabled && resLocals.submission
      ? getSubmittedGradingFiles({
          submittedAnswer: resLocals.submission.submitted_answer,
          urlPrefix: resLocals.urlPrefix,
          instanceQuestionId: resLocals.instance_question.id,
          submissionId: resLocals.submission.id,
        })
      : [];

  const renderFilePanel =
    submittedFiles.length > INITIAL_SUBMISSION_FILE_COUNT ? hydrateHtml : renderHtml;
  const editorFiles = gradingPanelProps.disabled
    ? []
    : submittedFiles.filter((file): file is EditorFile => file.kind !== null);

  return PageLayout({
    resLocals: {
      ...resLocals,
      // instance_question_info is reset to keep the default title from showing the student question number
      instance_question_info: undefined,
    },
    pageTitle: 'Manual Grading',
    navContext: {
      type: 'instructor',
      page: 'assessment',
      subPage: 'manual_grading',
    },
    options: {
      fullWidth: true,
      fullHeight: true,
      contentPadding: false,
      pageNote: `Instance - question ${resLocals.instance_question_info.instructor_question_number}`,
    },
    headContent: html`
      ${compiledStylesheetTag('instructorAssessmentManualGradingInstanceQuestion.css')}
      ${editorFiles.length > 0 ? compiledStylesheetTag('submissionFileAnnotationEditor.css') : ''}
      ${
        editorFiles.some((file) => file.kind === 'code')
          ? compiledStylesheetTag('submissionFileAnnotationCode.css')
          : ''
      }
      <meta
        name="mathjax-fonts-path"
        content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
      />
      ${compiledScriptTag('question.ts')}
      <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
      <script>
        document.urlPrefix = '${resLocals.urlPrefix}';
      </script>
      <style>
        .pl-kbd {
          display: inline-block;
          padding: 0.25rem;
          font-weight: 600;
          text-box: trim-both cap alphabetic;
        }

        .pl-kbd.kbd-semi-transparent {
          background-color: #c9d0d78f;
          color: inherit;
          border: 1px solid currentColor;
        }

        .js-selectable-rubric-item-label p {
          margin-bottom: 0;
        }
      </style>
      ${
        resLocals.question.type !== 'Freeform'
          ? html`
              <script src="${assetPath('javascripts/lodash.min.js')}"></script>
              <script src="${assetPath('javascripts/require.js')}"></script>
              <script src="${assetPath('localscripts/question.js')}"></script>
              <script src="${assetPath('localscripts/questionCalculation.js')}"></script>
            `
          : ''
      }
      ${unsafeHtml(resLocals.extraHeadersHtml)}
    `,
    preContent: submissionFileGradingEnabled ? NotebookPreviewModal() : '',
    content: html`
      <h1 class="visually-hidden">Instance Question Manual Grading</h1>
      <div class="instance-question-manual-grading d-flex flex-column flex-grow-1">
        <div class="d-flex flex-shrink-0 align-items-center justify-content-between gap-2 p-3">
          <nav aria-label="breadcrumb">
            <ol class="breadcrumb mb-0">
              <li class="breadcrumb-item">
                <a
                  href="${resLocals.urlPrefix}/assessment/${resLocals.assessment.id}/manual_grading"
                >
                  Manual grading
                </a>
              </li>
              <li class="breadcrumb-item">
                <a
                  href="${resLocals.urlPrefix}/assessment/${
                    resLocals.assessment.id
                  }/manual_grading/assessment_question/${resLocals.assessment_question.id}"
                >
                  Question ${resLocals.instance_question_info.instructor_question_number}.
                  ${resLocals.question.title}
                </a>
              </li>
              <li class="breadcrumb-item active" aria-current="page">Student submission</li>
            </ol>
          </nav>

          ${
            aiGradingEnabled
              ? html`
                  <form method="POST" class="card px-3 py-2 mb-0">
                    <input type="hidden" name="__action" value="toggle_ai_grading_mode" />
                    <input type="hidden" name="__csrf_token" value="${resLocals.__csrf_token}" />
                    <div class="form-check form-switch mb-0">
                      <input
                        class="form-check-input"
                        type="checkbox"
                        role="switch"
                        id="switchCheckDefault"
                        ${aiGradingMode ? 'checked' : ''}
                        onchange="setTimeout(() => this.form.submit(), 150)"
                      />
                      <label class="form-check-label" for="switchCheckDefault">
                        <i class="bi bi-stars"></i>
                        AI grading mode
                      </label>
                    </div>
                  </form>
                `
              : ''
          }
        </div>

        <div class="instance-question-manual-grading-panes">
          <div
            class="instance-question-manual-grading-question p-3"
            role="region"
            aria-label="Question and grading settings"
            tabindex="0"
          >
            <div id="manual-grading-editor"></div>
            <div id="manual-grading-question-content">
              ${
                resLocals.assessment_instance.open
                  ? html`
                      <div class="alert alert-danger" role="alert">
                        This assessment instance is still open. Student may still be able to submit
                        new answers.
                      </div>
                    `
                  : ''
              }
              ${
                submissionCredits.some((credit) => credit !== 100)
                  ? html`
                      <div class="alert alert-warning" role="alert">
                        There are submissions in this assessment instance with credit different than
                        100%. Submitting a manual grade will override any credit limits set for this
                        assessment instance.
                      </div>
                    `
                  : ''
              }
              <div class="mb-3">
                ${hydrateHtml(
                  <RubricSettings
                    hasCourseInstancePermissionEdit={
                      resLocals.authz_data.has_course_instance_permission_edit
                    }
                    assessmentQuestion={StaffAssessmentQuestionSchema.parse(
                      resLocals.assessment_question,
                    )}
                    rubricData={rubric_data}
                    csrfToken={__csrf_token}
                    aiGradingStats={aiGradingStats}
                    exportFileName={getRubricExportFileName({
                      courseShortName: resLocals.course.short_name,
                      courseInstanceShortName: resLocals.course_instance.short_name,
                      assessmentTid: resLocals.assessment.tid,
                      questionQid: resLocals.question.qid,
                    })}
                    templateKeys={{
                      params: Object.keys(resLocals.variant.params ?? {}),
                      correct_answers: Object.keys(resLocals.variant.true_answer ?? {}),
                      submitted_answers: Object.keys(resLocals.submission?.submitted_answer ?? {}),
                    }}
                  />,
                )}
              </div>

              ${
                instanceQuestionAiGradeProps
                  ? hydrateHtml(
                      <InstanceQuestionAiGrade
                        courseInstanceId={instanceQuestionAiGradeProps.courseInstanceId}
                        assessmentId={instanceQuestionAiGradeProps.assessmentId}
                        assessmentQuestionId={instanceQuestionAiGradeProps.assessmentQuestionId}
                        instanceQuestionId={instanceQuestionAiGradeProps.instanceQuestionId}
                        trpcCsrfToken={instanceQuestionAiGradeProps.trpcCsrfToken}
                        hasRubric={instanceQuestionAiGradeProps.hasRubric}
                        useCustomApiKeys={instanceQuestionAiGradeProps.useCustomApiKeys}
                        aiGradingSettingsUrl={instanceQuestionAiGradeProps.aiGradingSettingsUrl}
                        availableAiGradingProviders={
                          instanceQuestionAiGradeProps.availableAiGradingProviders
                        }
                        aiGradingRelativeCosts={instanceQuestionAiGradeProps.aiGradingRelativeCosts}
                        courseInstanceTrpcCsrfToken={
                          instanceQuestionAiGradeProps.courseInstanceTrpcCsrfToken
                        }
                        aiGradingLastSelectedCredentialId={
                          instanceQuestionAiGradeProps.aiGradingLastSelectedCredentialId
                        }
                        aiGradingLastSelectedModel={
                          instanceQuestionAiGradeProps.aiGradingLastSelectedModel
                        }
                        initialOngoingJobSequenceTokens={
                          instanceQuestionAiGradeProps.initialOngoingJobSequenceTokens
                        }
                        hasCourseInstancePermissionEdit={
                          instanceQuestionAiGradeProps.hasCourseInstancePermissionEdit
                        }
                      />,
                    )
                  : ''
              }
              ${QuestionContainer({
                resLocals,
                questionContext: 'manual_grading',
                showFooter: false,
                submittedFiles:
                  resLocals.submission && submittedFiles.length > 0
                    ? renderFilePanel(
                        <SubmissionFileGradingPanel
                          files={submittedFiles}
                          editor={
                            editorFiles.length
                              ? { gradingUrl, submissionId: resLocals.submission.id, search }
                              : undefined
                          }
                        />,
                      )
                    : '',
                aiGradingInfo,
              })}
            </div>
          </div>
          <div
            class="instance-question-manual-grading-sidebar p-3"
            role="region"
            aria-label="Grading controls and instructor information"
            tabindex="0"
          >
            <div class="card mb-4">
              <div class="card-header d-flex align-items-center justify-content-between">
                Grading
                ${
                  historyEnabled
                    ? html`
                        <a class="small" href="${gradingUrl}/grading_history">
                          <i class="bi bi-clock-history me-1" aria-hidden="true"></i>Grading history
                        </a>
                      `
                    : ''
                }
              </div>
              <div class="js-main-grading-panel">
                ${hydrateHtml(
                  <InstanceQuestionGradingPanel
                    conflict={
                      conflict_grading_job
                        ? {
                            conflictingGrade: {
                              gradedAt: conflict_grading_job.date
                                ? formatDateYMDHM(
                                    conflict_grading_job.date,
                                    resLocals.course_instance.display_timezone,
                                  )
                                : null,
                              graderName: conflict_grading_job.grader_name ?? 'an unknown grader',
                              gradingPanelData: buildInstanceQuestionGradingPanelProps({
                                resLocals,
                                gradingJob: conflict_grading_job,
                                context: 'conflicting',
                                annotationVersions: gradingPanelProps.submission.annotationVersions,
                                graders: gradingPanelProps.graders,
                                skipGradedSubmissions,
                                showSubmissionsAssignedToMeOnly,
                                enableSingleKeyShortcuts,
                              }),
                            },
                            existingGrade: {
                              gradedAt: formatDateYMDHM(
                                resLocals.instance_question.modified_at,
                                resLocals.course_instance.display_timezone,
                              ),
                              graderName:
                                lastGrader?.name ?? lastGrader?.uid ?? 'an unknown grader',
                              gradingPanelData: buildInstanceQuestionGradingPanelProps({
                                resLocals,
                                context: 'existing',
                                skipGradedSubmissions,
                                showSubmissionsAssignedToMeOnly,
                                enableSingleKeyShortcuts,
                              }),
                            },
                          }
                        : undefined
                    }
                    files={
                      editorFiles.length > 0 && resLocals.submission
                        ? {
                            search,
                            files: editorFiles,
                            submissionId: resLocals.submission.id,
                            instanceQuestionId: resLocals.instance_question.id,
                            courseInstanceId: resLocals.course_instance.id,
                            assessmentId: resLocals.assessment.id,
                            userId: resLocals.authn_user.id,
                            pdfAssets: pdfAnnotationAssets(),
                            enableSingleKeyShortcuts,
                          }
                        : undefined
                    }
                    draftClient={
                      draft || editorFiles.length > 0
                        ? {
                            courseInstanceId: resLocals.course_instance.id,
                            assessmentId: resLocals.assessment.id,
                            assessmentQuestionId: resLocals.assessment_question.id,
                            csrfToken: trpcCsrfToken,
                          }
                        : undefined
                    }
                    data={gradingPanelProps}
                  />,
                )}
              </div>
            </div>

            ${
              resLocals.file_list.length > 0
                ? PersonalNotesPanel({
                    fileList: resLocals.file_list,
                    context: 'question',
                    courseInstanceId: resLocals.course_instance.id,
                    assessment_instance: resLocals.assessment_instance,
                    authz_result: resLocals.authz_result,
                    variantId: resLocals.variant.id,
                    csrfToken: resLocals.__csrf_token,
                    allowNewUploads: false,
                  })
                : ''
            }
            ${InstructorInfoPanel({
              course: resLocals.course,
              course_instance: resLocals.course_instance,
              assessment: resLocals.assessment,
              assessment_instance: resLocals.assessment_instance,
              instance_question: resLocals.instance_question,
              assignedGrader,
              lastGrader,
              question: resLocals.question,
              variant: resLocals.variant,
              instance_group: resLocals.instance_group,
              instance_group_members: resLocals.instance_group_members,
              instance_user: resLocals.instance_user,
              instance_enrollment_id: resLocals.instance_enrollment_id,
              authz_data: resLocals.authz_data,
              question_is_shared: resLocals.question_is_shared,
              questionContext: 'manual_grading',
              csrfToken: resLocals.__csrf_token,
            })}
          </div>
        </div>
      </div>
    `,
  });
}
