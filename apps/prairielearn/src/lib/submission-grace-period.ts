import type { Request } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import {
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import { hasCorrectAssessmentPassword } from '../middlewares/studentAssessmentAccess.js';
import {
  selectOptionalLatestSubmissionId,
  selectOptionalLatestSubmissionRawAnswer,
  selectOptionalSubmissionIdByGracePeriodSaveUuid,
} from '../models/submission.js';

import { closeAssessmentInstance, gradeAssessmentInstance } from './assessment.js';
import {
  SUBMISSION_GRACE_PERIOD_CLIENT_DURATION_MS,
  SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS,
  type TimedSubmissionGracePeriodStatus,
} from './client/submission-grace-period.js';
import {
  AssessmentInstanceSchema,
  type Course,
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
  type SubmissionGracePeriodContext,
  type SubmissionGracePeriodSaveAccess,
  isSubmissionGracePeriodDeadlineCurrent,
  isSubmissionGracePeriodEnabled,
  selectOptionalSubmissionGracePeriodAccess,
} from './submission-grace-period-context.js';

const sql = loadSqlEquiv(import.meta.url);

const SubmissionGracePeriodVariantSchema = z.object({
  variant: VariantSchema,
  instance_question: InstanceQuestionSchema,
  question: QuestionSchema,
  question_access_mode: EnumQuestionAccessModeSchema,
});

export async function requireSubmissionGracePeriodAccess(
  req: Request,
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  action: 'save',
): Promise<SubmissionGracePeriodContext & SubmissionGracePeriodSaveAccess>;
export async function requireSubmissionGracePeriodAccess(
  req: Request,
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  action: 'status',
): Promise<(SubmissionGracePeriodContext & { canSave: boolean }) | { deadline: null }>;
export async function requireSubmissionGracePeriodAccess(
  req: Request,
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  action: 'finish',
): Promise<SubmissionGracePeriodContext | { deadline: null }>;
export async function requireSubmissionGracePeriodAccess(
  req: Request,
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  action: 'status' | 'save' | 'finish',
): Promise<
  | { deadline: null }
  | SubmissionGracePeriodContext
  | (SubmissionGracePeriodContext & { canSave: boolean })
  | (SubmissionGracePeriodContext & SubmissionGracePeriodSaveAccess)
> {
  if (!(await isSubmissionGracePeriodEnabled(locals))) {
    throw new HttpStatusError(403, 'Submission grace periods are not available');
  }
  const gracePeriod = await selectOptionalSubmissionGracePeriodAccess(
    locals,
    assessmentInstanceId,
    req.ip,
  );
  if (!gracePeriod) {
    throw new HttpStatusError(403, 'This exam saving period is no longer available');
  }
  if (gracePeriod.deadline === null) {
    if (action === 'save') throw new HttpStatusError(403, 'The exam deadline has changed');
    if (!hasCorrectAssessmentPassword(req, gracePeriod.password)) {
      throw new HttpStatusError(403, 'The current assessment password is required');
    }
    return { deadline: null };
  }
  if (action === 'save') {
    if (!gracePeriod.saveAccess) {
      throw new HttpStatusError(403, 'This exam saving period is no longer available');
    }
    if (!hasCorrectAssessmentPassword(req, gracePeriod.saveAccess.password)) {
      throw new HttpStatusError(403, 'The current assessment password is required');
    }
    return { ...gracePeriod, ...gracePeriod.saveAccess };
  }
  // Allow status/finish without the password cookie once the deadline passes so an
  // expired cookie cannot block finishing, while saves stay password-protected.
  if (
    locals.req_date < gracePeriod.deadline &&
    gracePeriod.saveAccess &&
    !hasCorrectAssessmentPassword(req, gracePeriod.saveAccess.password)
  ) {
    throw new HttpStatusError(403, 'The current assessment password is required');
  }
  if (action === 'status') {
    return { ...gracePeriod, canSave: gracePeriod.saveAccess !== null };
  }
  return gracePeriod;
}

/**
 * Returns true when an open exam can still accept a grace-period save for this request,
 * so question and submission views must not disclose correct answers yet.
 */
export async function isAcceptingSubmissionGracePeriodSaves(
  req: Request,
  locals: ResLocalsForPage<'instance-question'>,
): Promise<boolean> {
  if (
    locals.assessment.type !== 'Exam' ||
    !locals.assessment_instance.open ||
    !locals.instance_question.open ||
    locals.authz_result.active ||
    !(await isSubmissionGracePeriodEnabled(locals))
  ) {
    return false;
  }
  const gracePeriod = await selectOptionalSubmissionGracePeriodAccess(
    locals,
    locals.assessment_instance.id,
    req.ip,
  );
  if (!gracePeriod || gracePeriod.deadline === null || !gracePeriod.saveAccess) return false;
  return (
    locals.req_date.getTime() <
    gracePeriod.deadline.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS
  );
}

async function lockAssessmentInstance(assessmentInstanceId: string) {
  return await queryRow(
    sql.lock_assessment_instance,
    { assessment_instance_id: assessmentInstanceId },
    AssessmentInstanceSchema,
  );
}

async function lockAssessmentInstanceForSubmissionGracePeriod(
  context: SubmissionGracePeriodContext,
) {
  const instance = await lockAssessmentInstance(context.assessmentInstance.id);
  if (
    !(await isSubmissionGracePeriodDeadlineCurrent({ ...context, assessmentInstance: instance }))
  ) {
    throw new HttpStatusError(403, 'The exam deadline has changed');
  }
  return instance;
}

type SubmissionGracePeriodSaveContext = SubmissionGracePeriodContext &
  SubmissionGracePeriodSaveAccess & {
    hasQuestionPlanGrants: (question: Question) => Promise<boolean>;
  };

async function selectSubmissionGracePeriodVariant(
  context: SubmissionGracePeriodSaveContext,
  variantId: string,
) {
  const row = await queryOptionalRow(
    sql.select_variant,
    { variant_id: variantId, assessment_instance_id: context.assessmentInstance.id },
    SubmissionGracePeriodVariantSchema,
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
  requestDate,
  getClientFingerprintId,
  course,
}: {
  context: SubmissionGracePeriodSaveContext;
  variantId: string;
  gracePeriodSaveUuid: string;
  formData: Record<string, string | string[]> | null;
  requestDate: Date;
  getClientFingerprintId: () => Promise<string>;
  course: Course;
}) {
  if (requestDate < context.deadline) {
    throw new HttpStatusError(403, 'The exam deadline has not passed yet');
  }
  // Judge cutoff by request arrival (`res.locals.req_date`, sampled after body parsing,
  // with no separate upload allowance) and confirm already-persisted save UUIDs before
  // LDB/variant checks so retries still succeed after close or in another browser.
  const serverEnd = context.deadline.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS;
  async function checkSave(open: boolean) {
    const submissionId = await selectOptionalSubmissionIdByGracePeriodSaveUuid({
      assessment_instance_id: context.assessmentInstance.id,
      variant_id: variantId,
      auth_user_id: context.authnUserId,
      grace_period_save_uuid: gracePeriodSaveUuid,
    });
    if (submissionId !== null) return { submissionId };
    if (!open || requestDate.getTime() >= serverEnd) {
      throw new HttpStatusError(403, 'This exam is no longer accepting submissions');
    }
    return null;
  }

  const previous = await checkSave(context.assessmentInstance.open);
  if (previous) return previous;
  if (context.needsLockdownBrowser) {
    throw new HttpStatusError(403, 'Open this exam in LockDown Browser to save your answer.');
  }
  const { variant, question } = await selectSubmissionGracePeriodVariant(context, variantId);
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
  const clientFingerprintId = await getClientFingerprintId();
  // Parse outside the assessment_instances lock to avoid holding a DB lock during question
  // parsing (accepting that course issues may be logged if a concurrent Finish later rejects).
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
    // Finish or another Save can happen while the answer is being parsed.
    const instance = await lockAssessmentInstanceForSubmissionGracePeriod(context);
    const concurrentSave = await checkSave(instance.open);
    if (concurrentSave) return concurrentSave;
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

export function getSubmissionGracePeriodStatus(
  context: SubmissionGracePeriodContext & { canSave: boolean },
  now: Date,
): TimedSubmissionGracePeriodStatus {
  const clientEnd = context.deadline.getTime() + SUBMISSION_GRACE_PERIOD_CLIENT_DURATION_MS;
  const serverEnd = context.deadline.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS;
  return {
    serverNow: now.toISOString(),
    deadline: context.deadline.toISOString(),
    clientEnd: new Date(clientEnd).toISOString(),
    serverEnd: new Date(serverEnd).toISOString(),
    source: context.source,
    canSave: context.canSave,
    phase: !context.assessmentInstance.open
      ? 'finished'
      : now < context.deadline
        ? 'active'
        : now.getTime() < clientEnd
          ? 'grace_period'
          : context.source === 'prairietest'
            ? 'expired'
            : 'finishing',
  };
}

export async function finishSubmissionGracePeriod({
  context,
  now,
  getClientFingerprintId,
}: {
  context: SubmissionGracePeriodContext;
  now: () => Date;
  getClientFingerprintId: () => Promise<string>;
}) {
  if (!context.assessmentInstance.open) return { status: 'finished' as const };
  if (context.source === 'prairietest') return { status: 'expired' as const };
  if (now().getTime() < context.deadline.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS) {
    return { status: 'waiting' as const };
  }
  const clientFingerprintId = await getClientFingerprintId();
  const shouldGrade = await runInTransactionAsync(async () => {
    const instance = await lockAssessmentInstanceForSubmissionGracePeriod(context);
    // autoFinishExams intentionally does not defer for the 60s window (it only runs after 6h
    // idle) and retries grading if the request that closed the exam was interrupted.
    // Concurrent Finish calls return immediately once closed without waiting on peer grading.
    if (!instance.open) return false;
    if (now().getTime() < context.deadline.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS) {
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
