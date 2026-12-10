import type { Request } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import { getCurrentRequestDate } from '../middlewares/date.js';
import { hasCorrectAssessmentPassword } from '../middlewares/studentAssessmentAccess.js';
import {
  selectOptionalLatestSubmissionId,
  selectOptionalLatestSubmissionRawAnswer,
  selectOptionalSubmissionIdByGracePeriodSaveUuid,
} from '../models/submission.js';

import { closeAssessmentInstance, gradeAssessmentInstance } from './assessment.js';
import {
  SUBMISSION_GRACE_CLIENT_DURATION_MS,
  SUBMISSION_GRACE_SERVER_DURATION_MS,
  type TimedSubmissionGraceStatus,
} from './client/submission-grace.js';
import {
  AssessmentInstanceSchema,
  type Course,
  type EnumMode,
  EnumQuestionAccessModeSchema,
  InstanceQuestionSchema,
  type Question,
  QuestionSchema,
  VariantSchema,
} from './db-types.js';
import { insertParsedSubmission, parseSubmission } from './grading.js';
import { getGroupConfig, getGroupInfo, getQuestionGroupPermissions } from './groups.js';
import { idsEqual } from './id.js';
import { parseSubmissionBody } from './question-submission.js';
import type { ResLocalsForPage } from './res-locals.js';
import {
  type SubmissionGraceContext,
  isSubmissionGraceDeadlineCurrent,
  isSubmissionGraceEnabled,
  resolveSubmissionGraceDeadline,
  selectOptionalSubmissionGraceAccess,
} from './submission-grace-context.js';

const sql = loadSqlEquiv(import.meta.url);
const SUBMISSION_GRACE_UPLOAD_ALLOWANCE_MS = 5_000;

const GraceVariantSchema = z.object({
  variant: VariantSchema,
  instance_question: InstanceQuestionSchema,
  question: QuestionSchema,
  question_access_mode: EnumQuestionAccessModeSchema,
});

export async function requireSubmissionGraceAccess(
  req: Request,
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  action: 'status' | 'save' | 'finish',
) {
  if (!(await isSubmissionGraceEnabled(locals))) {
    throw new HttpStatusError(403, 'Submission grace periods are not available');
  }
  const grace = await selectOptionalSubmissionGraceAccess(locals, assessmentInstanceId, req.ip);
  if (!grace) throw new HttpStatusError(403, 'This exam saving period is no longer available');
  if (
    (action === 'save' || grace.deadline === null || locals.req_date < grace.deadline) &&
    !hasCorrectAssessmentPassword(req, grace.password)
  ) {
    throw new HttpStatusError(403, 'The current assessment password is required');
  }
  return grace;
}

async function lockAssessmentInstance(assessmentInstanceId: string) {
  return await queryRow(
    sql.lock_assessment_instance,
    { assessment_instance_id: assessmentInstanceId },
    AssessmentInstanceSchema,
  );
}

async function lockAssessmentInstanceForSubmissionGrace(context: SubmissionGraceContext) {
  const instance = await lockAssessmentInstance(context.assessmentInstance.id);
  if (context.reservationId !== null) {
    // A proctor may change the reservation independently of the assessment instance.
    await execute(sql.lock_reservation, { reservation_id: context.reservationId });
  }
  if (!(await isSubmissionGraceDeadlineCurrent({ ...context, assessmentInstance: instance }))) {
    throw new HttpStatusError(403, 'The exam deadline has changed');
  }
  return instance;
}

type SubmissionGraceSaveContext = SubmissionGraceContext & {
  credit: number | null;
  mode: EnumMode;
  needsLockdownBrowser: boolean;
  hasQuestionPlanGrants: (question: Question) => Promise<boolean>;
};

async function selectGraceVariant(context: SubmissionGraceSaveContext, variantId: string) {
  const row = await queryOptionalRow(
    sql.select_variant,
    { variant_id: variantId, assessment_instance_id: context.assessmentInstance.id },
    GraceVariantSchema,
  );
  if (
    !row ||
    !row.variant.open ||
    row.variant.broken_at !== null ||
    !row.instance_question.open ||
    ['blocked_sequence', 'blocked_lockpoint', 'read_only_lockpoint'].includes(
      row.question_access_mode,
    )
  ) {
    throw new HttpStatusError(403, 'This question is not accepting submissions');
  }
  if (!(await context.hasQuestionPlanGrants(row.question))) {
    throw new HttpStatusError(403, 'Access denied (plan grants missing)');
  }
  if (context.assessment.team_work) {
    const config = await getGroupConfig(context.assessment.id);
    if (config.has_roles) {
      const group = await getGroupInfo(context.assessmentInstance.team_id!, config);
      const permissions = await getQuestionGroupPermissions(
        row.instance_question.id,
        context.assessmentInstance.team_id!,
        context.userId,
      );
      if (!group.start || !permissions.can_view || !permissions.can_submit) {
        throw new HttpStatusError(403, 'Your group role cannot submit this question');
      }
    }
  }
  return row;
}

export async function saveSubmissionDuringGracePeriod({
  context,
  variantId,
  gracePeriodSaveUuid,
  formData,
  requestStartedAt,
  bodyParsedAt,
  clientFingerprintId,
  course,
}: {
  context: SubmissionGraceSaveContext;
  variantId: string;
  gracePeriodSaveUuid: string;
  formData: Record<string, string | string[]> | null;
  requestStartedAt: Date;
  bodyParsedAt: Date;
  clientFingerprintId: string;
  course: Course;
}) {
  if (requestStartedAt < context.deadline) {
    throw new HttpStatusError(403, 'This exam save is no longer available');
  }
  const serverEnd = context.deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS;
  async function checkSave(open: boolean) {
    const submissionId = await selectOptionalSubmissionIdByGracePeriodSaveUuid({
      assessment_instance_id: context.assessmentInstance.id,
      variant_id: variantId,
      auth_user_id: context.authnUserId,
      grace_period_save_uuid: gracePeriodSaveUuid,
    });
    if (submissionId !== null) return { submissionId };
    if (
      !open ||
      requestStartedAt.getTime() >= serverEnd ||
      bodyParsedAt.getTime() > serverEnd + SUBMISSION_GRACE_UPLOAD_ALLOWANCE_MS
    ) {
      throw new HttpStatusError(403, 'This exam is no longer accepting submissions');
    }
    return null;
  }

  const previous = await checkSave(context.assessmentInstance.open);
  if (previous) return previous;
  if (context.needsLockdownBrowser) {
    throw new HttpStatusError(403, 'Open this exam in LockDown Browser to save your answer.');
  }
  const { variant, question } = await selectGraceVariant(context, variantId);
  let submittedAnswer: Parameters<typeof parseSubmission>[0]['submitted_answer'];
  let sourceSubmissionId: string | null = null;
  if (formData === null) {
    if (
      question.workspace_image === null ||
      !question.workspace_graded_files?.length ||
      variant.workspace_id === null
    ) {
      throw new HttpStatusError(403, 'This question does not collect workspace files');
    }
    const latest = await selectOptionalLatestSubmissionRawAnswer({ variant_id: variant.id });
    sourceSubmissionId = latest?.id ?? null;
    submittedAnswer = latest?.raw_submitted_answer ?? {};
  } else {
    const parsed = parseSubmissionBody(formData, question.type);
    if (!parsed.variant_id || !idsEqual(parsed.variant_id, variant.id)) {
      throw new HttpStatusError(400, 'The submitted variant does not match the requested variant');
    }
    submittedAnswer = parsed.submitted_answer;
  }
  const parsed = await parseSubmission(
    {
      variant_id: variant.id,
      user_id: context.userId,
      auth_user_id: context.authnUserId,
      submitted_answer: submittedAnswer,
      credit: context.credit,
      mode: context.mode,
      client_fingerprint_id: clientFingerprintId,
      grace_period_save_uuid: gracePeriodSaveUuid,
    },
    variant,
    question,
    course,
  );

  return await runInTransactionAsync(async () => {
    // Finish, another Save, or a permissions change can happen while the answer is being parsed.
    const instance = await lockAssessmentInstanceForSubmissionGrace(context);
    const concurrentSave = await checkSave(instance.open);
    if (concurrentSave) return concurrentSave;
    await selectGraceVariant(context, variantId);
    if (formData === null) {
      const latestId = await selectOptionalLatestSubmissionId({ variant_id: variant.id });
      if (latestId !== sourceSubmissionId) {
        throw new HttpStatusError(
          409,
          'Another answer was saved. Try saving your workspace again.',
        );
      }
    }
    const { submission_id } = await insertParsedSubmission(parsed);
    return { submissionId: submission_id };
  });
}

export function getSubmissionGraceStatus(
  context: SubmissionGraceContext,
  now: Date,
): TimedSubmissionGraceStatus {
  const clientEnd = context.deadline.getTime() + SUBMISSION_GRACE_CLIENT_DURATION_MS;
  const serverEnd = context.deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS;
  return {
    serverNow: now.toISOString(),
    deadline: context.deadline.toISOString(),
    clientEnd: new Date(clientEnd).toISOString(),
    serverEnd: new Date(serverEnd).toISOString(),
    source: context.source,
    phase: !context.assessmentInstance.open
      ? 'finished'
      : now < context.deadline
        ? 'active'
        : now.getTime() < clientEnd
          ? 'grace'
          : context.source === 'prairietest'
            ? 'expired'
            : 'finishing',
  };
}

export async function finishSubmissionGracePeriod({
  context,
  now,
  clientFingerprintId,
}: {
  context: SubmissionGraceContext;
  now: () => Date;
  clientFingerprintId: string;
}) {
  if (context.source === 'prairietest') return { status: 'expired' as const };
  const shouldGrade = await runInTransactionAsync(async () => {
    const instance = await lockAssessmentInstanceForSubmissionGrace(context);
    // autoFinishExams retries grading if the request that closed the exam was interrupted.
    if (!instance.open) return false;
    if (now().getTime() < context.deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS) {
      return null;
    }
    await closeAssessmentInstance({
      assessment_instance_id: instance.id,
      authn_user_id: context.authnUserId,
      client_fingerprint_id: clientFingerprintId,
    });
    return true;
  });
  if (shouldGrade === null) return { status: 'waiting' as const };
  if (shouldGrade) {
    await gradeAssessmentInstance({
      assessment_instance_id: context.assessmentInstance.id,
      user_id: context.userId,
      authn_user_id: context.authnUserId,
      requireOpen: false,
      close: false,
      ignoreGradeRateLimit: true,
      ignoreRealTimeGradingDisabled: true,
      client_fingerprint_id: clientFingerprintId,
    });
  }
  return { status: 'finished' as const };
}

export async function finishSubmissionGraceIfEnabled(
  locals: Pick<
    ResLocalsForPage<'assessment-instance'>,
    | 'course'
    | 'course_instance'
    | 'assessment'
    | 'assessment_instance'
    | 'authz_result'
    | 'user'
    | 'authn_user'
    | 'req_date'
    | 'true_req_date'
  >,
  clientFingerprintId: string,
) {
  if (!locals.assessment_instance.date_limit || !(await isSubmissionGraceEnabled(locals))) {
    return null;
  }
  const expiry = await resolveSubmissionGraceDeadline({
    assessmentId: locals.assessment.id,
    assessmentInstance: locals.assessment_instance,
    userId: locals.user.id,
    examAccessEnd: locals.authz_result.exam_access_end,
  });
  if (!expiry) return null;
  return await finishSubmissionGracePeriod({
    context: {
      assessment: locals.assessment,
      assessmentInstance: locals.assessment_instance,
      ...expiry,
      userId: locals.user.id,
      authnUserId: locals.authn_user.id,
    },
    now: () => getCurrentRequestDate(locals),
    clientFingerprintId,
  });
}
