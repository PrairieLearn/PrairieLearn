import { type Request, type Response, Router } from 'express';
import asyncHandler from 'express-async-handler';
import { z } from 'zod';

import { EncodedData } from '@prairielearn/browser-utils';
import { HttpStatusError } from '@prairielearn/error';
import { html } from '@prairielearn/html';
import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import { PageLayout } from '../../components/PageLayout.js';
import {
  crossLockpoint,
  gradeAssessmentInstance,
  renderText,
  updateAssessmentInstance,
} from '../../lib/assessment.js';
import { canDeleteAssessmentInstance } from '../../lib/assessment.shared.js';
import { compiledScriptTag } from '../../lib/assets.js';
import { SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS } from '../../lib/client/submission-grace-period.js';
import type { File } from '../../lib/db-types.js';
import { deleteFile, uploadFile } from '../../lib/file-store.js';
import {
  getGroupConfig,
  getGroupInfo,
  getQuestionGroupPermissions,
  leaveGroup,
  updateGroupRoles,
} from '../../lib/groups.js';
import { canUserAssignGroupRoles } from '../../lib/groups.shared.js';
import { idsEqual } from '../../lib/id.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../lib/res-locals.js';
import { createSubmissionGracePeriodClientConfig } from '../../lib/submission-grace-period-client.js';
import {
  isSubmissionGracePeriodEnabled,
  resolveSubmissionGracePeriodDeadline,
  selectOptionalSubmissionGracePeriodInstance,
} from '../../lib/submission-grace-period-context.js';
import clientFingerprint, { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { generateCsrfToken } from '../../middlewares/csrfToken.js';
import logPageView from '../../middlewares/logPageView.js';
import selectAndAuthzAssessmentInstance, {
  type ResLocalsAssessmentInstance,
  selectOptionalAuthorizedAssessmentInstance,
} from '../../middlewares/selectAndAuthzAssessmentInstance.js';
import studentAssessmentAccess from '../../middlewares/studentAssessmentAccess.js';
import { selectAssessmentInstanceById } from '../../models/assessment-instance.js';
import { computeNextAllowedGradingTimeMs } from '../../models/instance-question.js';
import { selectVariantsByInstanceQuestion } from '../../models/variant.js';

import { StudentAssessmentInstance } from './studentAssessmentInstance.html.js';
import { InstanceQuestionRowSchema } from './studentAssessmentInstance.types.js';

const router = Router({ mergeParams: true });
const sql = loadSqlEquiv(import.meta.url);
const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

function canUseOrdinaryExamOverview({
  assessment,
  assessment_instance,
  assessment_instance_remaining_ms,
  authz_result,
}: ResLocalsAssessmentInstance) {
  if (assessment.type !== 'Exam' || !assessment_instance.open || !authz_result.authorized_edit) {
    return true;
  }
  if (assessment_instance_remaining_ms !== null && assessment_instance_remaining_ms <= 0) {
    return false;
  }
  return authz_result.active || authz_result.show_closed_assessment;
}

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res, next) => {
    const params = parseRequestParams(req, ParamsSchema);
    const instance = await selectOptionalAuthorizedAssessmentInstance(req, res);
    const showOrdinaryOverview = () => {
      if (!instance) throw new HttpStatusError(403, 'Access denied');
      Object.assign(res.locals, instance);
      next();
    };
    if (
      (instance && canUseOrdinaryExamOverview(instance)) ||
      !(await isSubmissionGracePeriodEnabled(res.locals))
    ) {
      return showOrdinaryOverview();
    }
    // After a PrairieTest reservation ends, ordinary access can no longer find it.
    const current =
      instance ??
      (await selectOptionalSubmissionGracePeriodInstance({
        assessmentInstanceId: params.assessment_instance_id,
        courseId: res.locals.course.id,
        courseInstanceId: res.locals.course_instance.id,
        userId: res.locals.user.id,
      }));
    if (current?.assessment.type !== 'Exam' || !current.assessment_instance.open) {
      return showOrdinaryOverview();
    }
    const expiry = await resolveSubmissionGracePeriodDeadline({
      assessmentId: current.assessment.id,
      assessmentInstance: current.assessment_instance,
      userId: res.locals.user.id,
      uid: res.locals.user.uid,
      asOf: res.locals.req_date,
    });
    if (!expiry || expiry.deadline > res.locals.req_date) return showOrdinaryOverview();

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Exam saving period',
        navContext: { type: 'plain', page: 'assessment_instance' },
        options: { enableNavbar: false, showFooter: false },
        headContent: html`
          ${compiledScriptTag('submissionGraceOverviewClient.ts')}
          ${EncodedData(
            {
              overviewUrl: req.baseUrl,
              csrfToken: generateCsrfToken({
                url: `${req.baseUrl}/submission_grace_period`,
                authnUserId: res.locals.authn_user.id,
              }),
            },
            'submission-grace-overview-data',
          )}
        `,
        content: html`
          <div class="card mx-auto mt-5" style="max-width: 42rem;">
            <div class="card-body p-4 text-center">
              <h1 class="h3" id="submission-grace-heading">Exam time limit expired</h1>
              <p id="submission-grace-message" role="status">Checking your saving period…</p>
              <div
                class="display-6 mb-3"
                id="submission-grace-countdown"
                role="timer"
                aria-label="Saving time remaining"
              ></div>
              <button type="button" class="btn btn-primary d-none" id="submission-grace-retry">
                Try again
              </button>
            </div>
          </div>
        `,
      }),
    );
  }),
);

async function ensureUpToDate(locals: ResLocalsForPage<'assessment-instance'>) {
  const updated = await updateAssessmentInstance(
    locals.assessment_instance.id,
    locals.authn_user.id,
  );
  if (updated) {
    // we updated the assessment_instance, so reload it
    locals.assessment_instance = await selectAssessmentInstanceById(locals.assessment_instance.id);
  }
}

async function processFileUpload(req: Request, res: Response) {
  if (!res.locals.assessment_instance.open) {
    throw new HttpStatusError(403, 'Assessment is not open');
  }
  if (!res.locals.assessment.allow_personal_notes) {
    throw new HttpStatusError(403, 'This assessment does not allow personal notes.');
  }
  if (!res.locals.authz_result.active) {
    throw new HttpStatusError(403, 'This assessment is not accepting submissions at this time.');
  }
  if (!req.file) {
    throw new HttpStatusError(400, 'Upload requested but no file provided');
  }
  await uploadFile({
    display_filename: req.file.originalname,
    contents: req.file.buffer,
    type: 'student_upload',
    assessment_id: res.locals.assessment.id,
    assessment_instance_id: res.locals.assessment_instance.id,
    instance_question_id: null,
    user_id: res.locals.user.id,
    authn_user_id: res.locals.authn_user.id,
  });
}

async function processTextUpload(req: Request, res: Response) {
  if (!res.locals.assessment_instance.open) {
    throw new HttpStatusError(403, 'Assessment is not open');
  }
  if (!res.locals.assessment.allow_personal_notes) {
    throw new HttpStatusError(403, 'This assessment does not allow personal notes.');
  }
  if (!res.locals.authz_result.active) {
    throw new HttpStatusError(403, 'This assessment is not accepting submissions at this time.');
  }
  await uploadFile({
    display_filename: req.body.filename,
    contents: Buffer.from(req.body.contents),
    type: 'student_upload',
    assessment_id: res.locals.assessment.id,
    assessment_instance_id: res.locals.assessment_instance.id,
    instance_question_id: null,
    user_id: res.locals.user.id,
    authn_user_id: res.locals.authn_user.id,
  });
}

async function processDeleteFile(req: Request, res: Response) {
  if (!res.locals.assessment_instance.open) {
    throw new HttpStatusError(403, 'Assessment is not open');
  }
  if (!res.locals.assessment.allow_personal_notes) {
    throw new HttpStatusError(403, 'This assessment does not allow personal notes.');
  }
  if (!res.locals.authz_result.active) {
    throw new HttpStatusError(403, 'This assessment is not accepting submissions at this time.');
  }

  // Check the requested file belongs to the current assessment instance
  const validFiles = (res.locals.file_list ?? []).filter((file: File) =>
    idsEqual(file.id, req.body.file_id),
  );
  if (validFiles.length === 0) {
    throw new HttpStatusError(404, `No such file_id: ${req.body.file_id}`);
  }
  const file = validFiles[0];

  if (file.type !== 'student_upload') {
    throw new HttpStatusError(403, `Cannot delete file type ${file.type} for file_id=${file.id}`);
  }

  await deleteFile(file.id, res.locals.authn_user.id);
}

router.post(
  '/',
  selectAndAuthzAssessmentInstance,
  studentAssessmentAccess,
  asyncHandler(async function (req, res, next) {
    if (
      !res.locals.authz_result.authorized_edit &&
      !res.locals.authz_data.has_course_instance_permission_edit
    ) {
      throw new HttpStatusError(403, 'Not authorized');
    }
    if (
      !res.locals.authz_result.authorized_edit &&
      ['attach_file', 'attach_text', 'delete_file', 'timeLimitFinish', 'leave_group'].includes(
        req.body.__action,
      )
    ) {
      throw new HttpStatusError(403, 'Action is only permitted to students, not staff');
    }

    if (req.body.__action === 'attach_file') {
      await processFileUpload(req, res);
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'attach_text') {
      await processTextUpload(req, res);
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'delete_file') {
      await processDeleteFile(req, res);
      res.redirect(req.originalUrl);
    } else if (['grade', 'finish', 'timeLimitFinish'].includes(req.body.__action)) {
      if (
        req.body.__action === 'grade' &&
        (!res.locals.authz_result.active || res.locals.assessment_instance_time_limit_expired)
      ) {
        throw new HttpStatusError(
          403,
          'This assessment is not accepting submissions at this time.',
        );
      }
      const timeLimitFinish = req.body.__action === 'timeLimitFinish';
      if (timeLimitFinish) {
        const { course, course_instance, user, assessment_instance, req_date } = res.locals;
        const pastGracePeriod =
          assessment_instance.mode !== 'Exam' &&
          assessment_instance.date_limit !== null &&
          req_date.getTime() >=
            assessment_instance.date_limit.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS;
        // When the submission grace period is enabled, don't immediately close the exam
        // on timer expiration; redirect to the overview so pending answers can be saved
        // during the grace period before finishing. Once the server grace period has
        // elapsed for a native exam, fall through so stale/legacy tabs can still close it.
        if (
          !pastGracePeriod &&
          (await isSubmissionGracePeriodEnabled({ course, course_instance, user }))
        ) {
          return res.redirect(req.baseUrl);
        }
        // The timer can also fire when access ends before the exam's own time limit.
        if (!res.locals.assessment_instance_time_limit_expired) {
          return res.redirect(req.originalUrl);
        }
      }

      const isFinishing = ['finish', 'timeLimitFinish'].includes(req.body.__action);
      await gradeAssessmentInstance({
        assessment_instance_id: res.locals.assessment_instance.id,
        user_id: res.locals.user.id,
        authn_user_id: res.locals.authn_user.id,
        requireOpen: true,
        close: isFinishing,
        ignoreGradeRateLimit: isFinishing,
        ignoreRealTimeGradingDisabled: isFinishing,
        client_fingerprint_id: isFinishing ? await getClientFingerprintId(req, res) : null,
      });

      res.redirect(timeLimitFinish ? `${req.baseUrl}?timeLimitExpired=true` : req.originalUrl);
    } else if (req.body.__action === 'cross_lockpoint') {
      if (!res.locals.authz_result.authorized_edit) {
        throw new HttpStatusError(403, 'Action is only permitted to the assessment owner');
      }
      if (
        !res.locals.assessment_instance.open ||
        !res.locals.authz_result.active ||
        res.locals.assessment_instance_time_limit_expired
      ) {
        throw new HttpStatusError(
          403,
          'This assessment is not accepting submissions at this time.',
        );
      }
      const zoneId = IdSchema.parse(req.body.zone_id);
      await crossLockpoint({
        assessmentInstance: res.locals.assessment_instance,
        zoneId,
        authnUser: res.locals.authn_user,
      });
      res.redirect(req.originalUrl);
    } else if (req.body.__action === 'leave_group') {
      if (!res.locals.authz_result.active) {
        throw new HttpStatusError(400, 'Unauthorized request.');
      }
      await leaveGroup(res.locals.assessment.id, res.locals.user.id, res.locals.authn_user.id);
      res.redirect(
        `/pl/course_instance/${res.locals.course_instance.id}/assessment/${res.locals.assessment.id}`,
      );
    } else if (req.body.__action === 'update_group_roles') {
      await updateGroupRoles(
        req.body,
        res.locals.assessment.id,
        res.locals.assessment_instance.team_id,
        res.locals.user.id,
        res.locals.authz_data.has_course_instance_permission_edit,
        res.locals.authn_user.id,
      );
      res.redirect(req.originalUrl);
    } else {
      // The 'regenerate_instance' action is handled in the
      // studentAssessmentAccess middleware, so it doesn't need to be handled
      // here.
      next(new HttpStatusError(400, `unknown __action: ${req.body.__action}`));
    }
  }),
);

router.get(
  '/',
  studentAssessmentAccess,
  // Only track fingerprint changes alongside page views.
  clientFingerprint,
  logPageView('studentAssessmentInstance'),
  typedAsyncHandler<
    'assessment-instance',
    {
      has_manual_grading_question: boolean;
      has_auto_grading_question: boolean;
      assessment_text_templated: string | null;
    }
  >(async (req, res, _next) => {
    if (res.locals.assessment.type === 'Homework') {
      await ensureUpToDate(res.locals);
    }
    const instance_question_rows = await queryRows(
      sql.select_instance_questions,
      { assessment_instance_id: res.locals.assessment_instance.id },
      InstanceQuestionRowSchema,
    );
    const allPreviousVariants = await selectVariantsByInstanceQuestion({
      assessment_instance_id: res.locals.assessment_instance.id,
    });
    for (const row of instance_question_rows) {
      row.previous_variants = allPreviousVariants.filter((variant) =>
        idsEqual(variant.instance_question_id, row.instance_question.id),
      );
      if (row.assessment_question.grade_rate_minutes) {
        row.allowGradeLeftMs = await computeNextAllowedGradingTimeMs({
          instanceQuestionId: row.instance_question.id,
        });
      }
    }

    res.locals.has_manual_grading_question = instance_question_rows.some(
      ({ instance_question: iq, assessment_question: aq }) =>
        aq.max_manual_points || iq.manual_points || iq.requires_manual_grading,
    );
    res.locals.has_auto_grading_question = instance_question_rows.some(
      ({ instance_question: iq, assessment_question: aq }) =>
        aq.max_auto_points || iq.auto_points || !aq.max_points,
    );
    const assessment_text_templated = renderText(res.locals.assessment, res.locals.urlPrefix);
    res.locals.assessment_text_templated = assessment_text_templated;

    const showTimeLimitExpiredModal = req.query.timeLimitExpired === 'true';
    const submissionGrace = await createSubmissionGracePeriodClientConfig(res.locals);

    if (!res.locals.assessment.team_work) {
      res.send(
        StudentAssessmentInstance({
          instance_question_rows,
          showTimeLimitExpiredModal,
          submissionGrace,
          userCanDeleteAssessmentInstance: canDeleteAssessmentInstance(res.locals),
          resLocals: res.locals,
        }),
      );
      return;
    }

    // Get the group config info
    const groupConfig = await getGroupConfig(res.locals.assessment.id);
    const groupInfo = await getGroupInfo(res.locals.assessment_instance.team_id!, groupConfig);
    const userCanAssignRoles =
      groupConfig.has_roles &&
      (canUserAssignGroupRoles(groupInfo, res.locals.user.id) ||
        res.locals.authz_data.has_course_instance_permission_edit);

    if (groupConfig.has_roles) {
      // Get the role permissions. If the authorized user has course instance
      // permission, then role restrictions don't apply.
      if (!res.locals.authz_data.has_course_instance_permission_view) {
        for (const row of instance_question_rows) {
          row.group_role_permissions = await getQuestionGroupPermissions(
            row.instance_question.id,
            res.locals.assessment_instance.team_id!,
            res.locals.authz_data.user.id,
          );
        }
      }
    }

    res.send(
      StudentAssessmentInstance({
        instance_question_rows,
        showTimeLimitExpiredModal,
        submissionGrace,
        groupConfig,
        groupInfo,
        userCanAssignRoles,
        userCanDeleteAssessmentInstance: canDeleteAssessmentInstance(res.locals),
        resLocals: res.locals,
      }),
    );
  }),
);

export default router;
