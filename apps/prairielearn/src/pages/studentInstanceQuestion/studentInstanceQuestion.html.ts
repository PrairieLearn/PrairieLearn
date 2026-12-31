import { EncodedData } from '@prairielearn/browser-utils';
import { compiledScriptPath, compiledStylesheetTag } from '@prairielearn/compiled-assets';
import { html, unsafeHtml } from '@prairielearn/html';

import {
  RegenerateInstanceAlert,
  RegenerateInstanceModal,
} from '../../components/AssessmentRegenerate.js';
import { AssessmentScorePanel } from '../../components/AssessmentScorePanel.js';
import { CalculatorDrawerHeadScripts } from '../../components/CalculatorAssets.js';
import {
  CALCULATOR_PRESETS,
  CalculatorDrawer,
  CalculatorDrawerToggle,
} from '../../components/CalculatorDrawer.js';
import { InstructorInfoPanel } from '../../components/InstructorInfoPanel.js';
import { PageLayout } from '../../components/PageLayout.js';
import { PersonalNotesPanel } from '../../components/PersonalNotesPanel.js';
import { QuestionBrowserServicesData } from '../../components/QuestionBrowserServicesData.js';
import { QuestionContainer, QuestionTitle } from '../../components/QuestionContainer.js';
import { QuestionDialogData } from '../../components/QuestionDialogData.js';
import { QuestionNavSideGroup } from '../../components/QuestionNavigation.js';
import { QuestionScorePanel } from '../../components/QuestionScore.js';
import { assetPath, compiledScriptTag, nodeModulesAssetPath } from '../../lib/assets.js';
import { type CopyTarget } from '../../lib/copy-content.js';
import type { AssessmentTool, User } from '../../lib/db-types.js';
import { getRoleNamesForUser } from '../../lib/groups.shared.js';
import type { ResLocalsInstanceQuestionRender } from '../../lib/question-render.types.js';
import type { ResLocalsForPage } from '../../lib/res-locals.js';
import { CalculatorSettingsSchema } from '../../schemas/infoAssessment.js';
import type { InstanceQuestionTrpcClientOptions } from '../../trpc/instanceQuestion/client.js';

export function StudentInstanceQuestion({
  resLocals,
  questionHostingUpdate,
  renderState,
  userCanDeleteAssessmentInstance,
  assignedGrader,
  lastGrader,
  questionCopyTargets,
  enabledTools = [],
  unsavedSubmissionConfig,
  unsavedSubmissionRecovery,
}: {
  questionHostingUpdate: boolean;
  resLocals: ResLocalsForPage<'instance-question'>;
  renderState: ResLocalsInstanceQuestionRender | null;
  userCanDeleteAssessmentInstance: boolean;
  assignedGrader?: User | null;
  lastGrader?: User | null;
  questionCopyTargets?: CopyTarget[] | null;
  enabledTools?: AssessmentTool[];
  unsavedSubmissionConfig?: InstanceQuestionTrpcClientOptions & {
    uuid: string;
    discardUrl: string;
  };
  unsavedSubmissionRecovery?: {
    clientOptions: InstanceQuestionTrpcClientOptions & { variantId: string; revision: string };
    savedAtText: string;
  };
}) {
  const questionContext =
    resLocals.assessment.type === 'Exam' ? 'student_exam' : 'student_homework';
  // TODO: support more tools
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  const calculator = enabledTools.find((t) => t.tool === 'calculator');
  const regenerateAlert = userCanDeleteAssessmentInstance ? RegenerateInstanceAlert() : '';

  return PageLayout({
    resLocals,
    pageTitle: '',
    navContext: {
      type: 'student',
      page: 'assessment_instance',
    },
    options: {
      contentContainerClassName: questionHostingUpdate ? 'question-page-layout' : '',
    },
    headContent: html`
      ${questionHostingUpdate ? compiledStylesheetTag('questionLayout.css') : ''}
      <meta
        name="mathjax-fonts-path"
        content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
      />
      ${compiledScriptTag('question.ts')} ${calculator ? CalculatorDrawerHeadScripts() : ''}
      ${unsavedSubmissionConfig ? EncodedData(unsavedSubmissionConfig, 'unsaved-submission-data') : ''}
      ${unsavedSubmissionRecovery ? EncodedData(unsavedSubmissionRecovery.clientOptions, 'unsaved-submission-recovery-data') : ''}
      ${unsavedSubmissionConfig || unsavedSubmissionRecovery ? html`<script defer src="${compiledScriptPath('unsavedSubmissionsClient.ts')}"></script>` : ''}
      ${
        resLocals.assessment.type === 'Exam'
          ? html`
              ${compiledScriptTag('examTimeLimitCountdown.ts')}
              ${EncodedData(
                {
                  serverRemainingMS: resLocals.assessment_instance_remaining_ms,
                  serverTimeLimitMS: resLocals.assessment_instance_time_limit_ms,
                  serverUpdateURL: `${resLocals.urlPrefix}/assessment_instance/${resLocals.assessment_instance.id}/time_remaining`,
                  canTriggerFinish: resLocals.authz_result.authorized_edit,
                  showsTimeoutWarning: true,
                  reloadOnFail: true,
                  csrfToken: resLocals.__csrf_token,
                },
                'time-limit-data',
              )}
            `
          : ''
      }
      <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
      <script>
        document.urlPrefix = '${resLocals.urlPrefix}';
      </script>
      ${
        renderState?.variant == null
          ? ''
          : html`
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
              ${unsafeHtml(renderState.extraHeadersHtml)}
            `
      }
    `,
    preContent: html`
      ${
        userCanDeleteAssessmentInstance
          ? RegenerateInstanceModal({ csrfToken: resLocals.__csrf_token })
          : ''
      }
    `,
    postContent: html`
      ${questionHostingUpdate && renderState?.variant ? QuestionDialogData({ resLocals, questionCopyTargets }) : ''}
      ${
        calculator
          ? CalculatorDrawer({
              storageKey: `calculator-${resLocals.assessment.uuid}-${resLocals.assessment_instance.id}`,
              features:
                CALCULATOR_PRESETS[
                  CalculatorSettingsSchema.parse(calculator.settings).type ?? 'advanced'
                ],
            })
          : ''
      }
    `,
    content: html`
      ${questionHostingUpdate && renderState?.variant != null ? QuestionBrowserServicesData({ resLocals, questionContext }) : ''}
      ${questionHostingUpdate ? '' : regenerateAlert}
      <div class="row question-page-row">
        <div
          class="col-lg-9 col-sm-12 question-page-question"
          ${questionHostingUpdate ? html`role="region" aria-label="Question" tabindex="0"` : ''}
        >
          ${questionHostingUpdate ? regenerateAlert : ''}
          ${
            unsavedSubmissionRecovery
              ? html`
                  <section
                    id="unsaved-submission-recovery"
                    class="alert alert-warning"
                    aria-labelledby="draft-heading"
                  >
                    <h2 id="draft-heading" class="h5">You have unsaved work</h2>
                    <p>
                      Your draft was saved at ${unsavedSubmissionRecovery.savedAtText}. Restoring it
                      saves those answers without grading them.
                    </p>
                    ${
                      resLocals.assessment_instance.group_id !== null
                        ? html`<p>
                            Restoring makes this your group's latest saved answer and can cancel
                            pending grading of the previous answer.
                          </p>`
                        : ''
                    }
                    ${
                      unsavedSubmissionConfig
                        ? html`<p data-recovery-replacement>
                            If you make changes here and leave them unsaved for two minutes, they
                            will replace this draft.
                          </p>`
                        : ''
                    }
                    <p data-recovery-error class="alert alert-danger" role="alert" hidden></p>
                    <fieldset
                      class="d-flex flex-wrap gap-2"
                      data-recovery-actions
                      aria-labelledby="draft-heading"
                    >
                      <button type="button" class="btn btn-primary" data-action="restore">
                        Restore answers
                      </button>
                      <button type="button" class="btn btn-secondary" data-action="dismiss">
                        Discard draft
                      </button>
                    </fieldset>
                  </section>
                `
              : ''
          }
          ${
            resLocals.instance_question_info.question_access_mode === 'read_only_lockpoint'
              ? html`
                  <div class="alert alert-warning">
                    This question is read-only because you advanced past a lockpoint. You can review
                    your previous submissions but cannot make new ones.
                  </div>
                `
              : ''
          }
          ${
            renderState?.variant == null
              ? html`
                  <div class="card mb-4">
                    <div class="card-header bg-primary text-white">
                      <h1>
                        ${QuestionTitle({
                          questionContext,
                          question: resLocals.question,
                          questionNumber: resLocals.instance_question_info.question_number,
                          showQuestionTitles: !!resLocals.assessment.show_question_titles,
                        })}
                      </h1>
                    </div>
                    <div class="card-body">
                      This question was not viewed while the assessment was open, so no variant was
                      created.
                    </div>
                  </div>
                `
              : QuestionContainer({
                  questionHostingUpdate,
                  resLocals,
                  questionContext,
                  questionCopyTargets,
                  showFooter: resLocals.assessment_instance.open,
                })
          }
        </div>

        <div
          class="col-lg-3 col-sm-12 question-page-sidebar"
          ${questionHostingUpdate ? html`role="region" aria-label="Question information" tabindex="0"` : ''}
        >
          ${
            resLocals.assessment.type === 'Exam'
              ? html`
                  <div class="card mb-4">
                    <div class="card-header bg-secondary">
                      <h2>
                        <a
                          class="text-white"
                          href="${resLocals.urlPrefix}/assessment_instance/${
                            resLocals.assessment_instance.id
                          }/"
                        >
                          ${resLocals.assessment_set.name} ${resLocals.assessment.number}
                        </a>
                      </h2>
                    </div>

                    <div class="card-body">
                      <div class="d-flex justify-content-center">
                        <a
                          class="btn btn-info"
                          href="${resLocals.urlPrefix}/assessment_instance/${
                            resLocals.assessment_instance.id
                          }/"
                        >
                          Assessment overview
                        </a>
                      </div>

                      ${
                        resLocals.assessment_instance.open &&
                        resLocals.assessment_instance_remaining_ms != null
                          ? html`
                              <div class="mt-3">
                                <div id="countdownProgress"></div>
                                <p class="mb-0">
                                  Time remaining: <span id="countdownDisplay"></span>
                                </p>
                              </div>
                            `
                          : ''
                      }
                    </div>
                  </div>
                `
              : AssessmentScorePanel({
                  urlPrefix: resLocals.urlPrefix,
                  assessment: resLocals.assessment,
                  assessment_set: resLocals.assessment_set,
                  assessment_instance: resLocals.assessment_instance,
                })
          }
          ${QuestionScorePanel({
            instance_question: resLocals.instance_question,
            assessment: resLocals.assessment,
            assessment_question: resLocals.assessment_question,
            question: resLocals.question,
            assessment_instance: resLocals.assessment_instance,
            instance_question_info: resLocals.instance_question_info,
            variant: renderState?.variant ?? undefined,
            authz_result: resLocals.authz_result,
            csrfToken: resLocals.__csrf_token,
            allowGradeLeftMs: renderState?.allowGradeLeftMs ?? 0,
          })}
          ${QuestionNavSideGroup({
            urlPrefix: resLocals.urlPrefix,
            assessmentInstanceId: resLocals.assessment_instance.id,
            prevInstanceQuestionId: resLocals.instance_question_info.prev_instance_question.id,
            nextInstanceQuestionId: resLocals.instance_question_info.next_instance_question.id,
            nextQuestionAccessMode:
              resLocals.instance_question_info.next_instance_question.question_access_mode,
            prevGroupRolePermissions: resLocals.prev_instance_question_role_permissions,
            nextGroupRolePermissions: resLocals.next_instance_question_role_permissions,
            advanceScorePerc: resLocals.instance_question_info.advance_score_perc,
            userGroupRoles: resLocals.group_info
              ? getRoleNamesForUser(resLocals.group_info, resLocals.user).join(', ')
              : null,
          })}
          ${
            resLocals.assessment.allow_personal_notes
              ? PersonalNotesPanel({
                  fileList: resLocals.file_list,
                  context: 'question',
                  courseInstanceId: resLocals.course_instance.id,
                  assessment_instance: resLocals.assessment_instance,
                  authz_result: resLocals.authz_result,
                  variantId: renderState?.variant.id,
                  csrfToken: resLocals.__csrf_token,
                  lockdownBrowser: resLocals.lockdown_browser,
                })
              : ''
          }
          ${calculator ? CalculatorDrawerToggle() : ''}
          ${InstructorInfoPanel({
            course: resLocals.course,
            course_instance: resLocals.course_instance,
            assessment: resLocals.assessment,
            assessment_instance: resLocals.assessment_instance,
            instance_question: resLocals.instance_question,
            assignedGrader,
            lastGrader,
            question: resLocals.question,
            variant: renderState?.variant ?? undefined,
            instance_group: resLocals.instance_group,
            instance_group_members: resLocals.instance_group_members,
            instance_user: resLocals.instance_user,
            instance_enrollment_id: resLocals.instance_enrollment_id,
            authz_data: resLocals.authz_data,
            question_is_shared: renderState?.question_is_shared ?? false,
            questionContext:
              resLocals.assessment.type === 'Exam' ? 'student_exam' : 'student_homework',
            csrfToken: resLocals.__csrf_token,
          })}
        </div>
      </div>
    `,
  });
}
