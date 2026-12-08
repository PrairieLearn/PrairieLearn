import { randomUUID } from 'node:crypto';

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
import {
  completeAssessmentInstanceGraceSave,
  deleteExpiredAssessmentInstanceGraceSaves,
  hasActiveAssessmentInstanceGraceSaves,
  insertAssessmentInstanceGraceSave,
  selectOptionalAssessmentInstanceGraceSave,
} from '../models/assessment-instance-grace-save.js';
import { selectOptionalLatestSubmissionRawAnswer } from '../models/submission.js';

import { closeAssessmentInstance, gradeAssessmentInstance } from './assessment.js';
import {
  EXAM_GRACE_ADMISSION_DURATION_MS,
  EXAM_GRACE_CLIENT_DURATION_MS,
  EXAM_GRACE_FINALIZATION_DELAY_MS,
  EXAM_GRACE_SERVER_DURATION_MS,
} from './client/exam-grace.js';
import {
  AssessmentInstanceSchema,
  EnumQuestionAccessModeSchema,
  InstanceQuestionSchema,
  type Question,
  QuestionSchema,
  VariantSchema,
} from './db-types.js';
import {
  type VerifiedExamGraceContext,
  isExamGraceDeadlineCurrent,
  resolveExamGraceDeadline,
} from './exam-grace-context.js';
import { features } from './features/index.js';
import { saveSubmission } from './grading.js';
import { getGroupConfig, getGroupInfo, getQuestionGroupPermissions } from './groups.js';
import { idsEqual } from './id.js';
import { parseSubmissionBody } from './question-submission.js';
import type { ResLocalsForPage } from './res-locals.js';

const sql = loadSqlEquiv(import.meta.url);

const GraceVariantSchema = z.object({
  variant: VariantSchema,
  instance_question: InstanceQuestionSchema,
  question: QuestionSchema,
  question_access_mode: EnumQuestionAccessModeSchema,
});

async function lockAssessmentInstance(assessmentInstanceId: string) {
  return await queryRow(
    sql.lock_assessment_instance,
    { assessment_instance_id: assessmentInstanceId },
    AssessmentInstanceSchema,
  );
}

async function lockAssessmentInstanceForExamGrace(context: VerifiedExamGraceContext) {
  const instance = await lockAssessmentInstance(context.assessmentInstance.id);
  if (context.reservationId !== null) {
    // A proctor may change the reservation independently of the assessment instance.
    await execute(sql.lock_reservation, { reservation_id: context.reservationId });
  }
  if (!(await isExamGraceDeadlineCurrent({ ...context, assessmentInstance: instance }))) {
    throw new HttpStatusError(403, 'The exam deadline has changed');
  }
  return instance;
}

type ExamGraceSaveContext = VerifiedExamGraceContext & {
  hasQuestionPlanGrants: (question: Question) => Promise<boolean>;
};

async function selectGraceVariant(context: ExamGraceSaveContext, variantId: string) {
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

export async function beginExamGraceSave({
  context,
  variantId,
  saveId,
  previousSaveId,
  receivedAt,
  now,
}: {
  context: ExamGraceSaveContext;
  variantId: string;
  saveId?: string;
  previousSaveId?: string;
  receivedAt: Date;
  now: () => Date;
}) {
  const admissionEnd = context.deadline.getTime() + EXAM_GRACE_SERVER_DURATION_MS;
  // An on-time request may finish parsing or acquire the assessment lock after the cutoff.
  const canAdmit = receivedAt.getTime() < admissionEnd;
  if (!context.canSave || receivedAt < context.deadline || (!canAdmit && !saveId)) {
    throw new HttpStatusError(403, 'The exam saving period is not available');
  }
  return await runInTransactionAsync(async () => {
    const instance = await lockAssessmentInstanceForExamGrace(context);
    if (!instance.open) {
      throw new HttpStatusError(403, 'The exam is no longer accepting submissions');
    }
    const { variant } = await selectGraceVariant(context, variantId);
    const id = saveId ?? randomUUID();
    // With a new deadline, first settle any ambiguous submission of the same frozen answer.
    // The instance lock also prevents an old completion racing this decision.
    const existing = previousSaveId ? await selectOptionalAssessmentInstanceGraceSave(id) : null;
    if (previousSaveId && !existing) {
      const previous = await selectOptionalAssessmentInstanceGraceSave(previousSaveId);
      if (
        !previous ||
        !idsEqual(previous.assessment_instance_id, instance.id) ||
        !idsEqual(previous.user_id, context.userId) ||
        !idsEqual(previous.variant_id, variant.id) ||
        previous.deadline.getTime() === context.deadline.getTime()
      ) {
        throw new HttpStatusError(403, 'The earlier exam save could not be confirmed');
      }
      if (previous.submission_id !== null) {
        return {
          id: previous.id,
          expiresAt: previous.expires_at.toISOString(),
          submissionId: previous.submission_id,
        };
      }
    }
    const created =
      canAdmit && !existing
        ? await insertAssessmentInstanceGraceSave({
            id,
            assessment_instance_id: instance.id,
            variant_id: variant.id,
            user_id: context.userId,
            deadline: context.deadline,
            expires_at: new Date(now().getTime() + EXAM_GRACE_ADMISSION_DURATION_MS),
            credit: context.credit,
            mode: context.mode,
          })
        : null;
    // A retry may recover the original admission after the cutoff without extending its expiry.
    const save = existing ?? created ?? (await selectOptionalAssessmentInstanceGraceSave(id));
    if (
      !save ||
      !idsEqual(save.assessment_instance_id, instance.id) ||
      !idsEqual(save.user_id, context.userId) ||
      !idsEqual(save.variant_id, variant.id) ||
      save.deadline.getTime() !== context.deadline.getTime() ||
      save.expires_at <= now()
    ) {
      throw new HttpStatusError(403, 'This exam save is no longer available');
    }
    await deleteExpiredAssessmentInstanceGraceSaves({
      now: now(),
      assessment_instance_id: instance.id,
    });
    return { id: save.id, expiresAt: save.expires_at.toISOString() };
  });
}

interface ExamGraceSaveOptions {
  context: ExamGraceSaveContext;
  saveId: string;
  now: () => Date;
  clientFingerprintId: string;
  course: Parameters<typeof saveSubmission>[3];
}

async function saveExamGraceAnswer({
  context,
  saveId,
  now,
  clientFingerprintId,
  course,
  getSubmittedAnswer,
}: ExamGraceSaveOptions & {
  getSubmittedAnswer: (
    row: z.infer<typeof GraceVariantSchema>,
  ) => Promise<Parameters<typeof saveSubmission>[0]['submitted_answer']>;
}) {
  if (!context.canSave) {
    throw new HttpStatusError(403, 'This exam save is no longer available');
  }
  return await runInTransactionAsync(async () => {
    const instance = await lockAssessmentInstanceForExamGrace(context);
    const admission = await selectOptionalAssessmentInstanceGraceSave(saveId);
    if (
      !admission ||
      !idsEqual(admission.assessment_instance_id, instance.id) ||
      !idsEqual(admission.user_id, context.userId) ||
      admission.expires_at <= now() ||
      admission.deadline.getTime() !== context.deadline.getTime()
    ) {
      throw new HttpStatusError(403, 'This exam save is no longer available');
    }
    // A retry may follow a committed save whose response never reached the student.
    if (admission.submission_id !== null) return { submissionId: admission.submission_id };
    if (!instance.open) {
      throw new HttpStatusError(403, 'This exam save is no longer available');
    }
    const row = await selectGraceVariant(context, admission.variant_id);
    const { variant, question } = row;
    const submittedAnswer = await getSubmittedAnswer(row);
    const result = await saveSubmission(
      {
        variant_id: variant.id,
        user_id: context.userId,
        auth_user_id: context.authnUserId,
        submitted_answer: submittedAnswer,
        credit: admission.credit,
        mode: admission.mode,
        client_fingerprint_id: clientFingerprintId,
        grace_period: true,
      },
      variant,
      question,
      course,
      { workspaceFileDeadline: admission.deadline },
    );
    await completeAssessmentInstanceGraceSave({
      id: admission.id,
      submission_id: result.submission_id,
    });
    return { submissionId: result.submission_id };
  });
}

export async function saveExamGraceSubmission({
  formData,
  ...options
}: ExamGraceSaveOptions & { formData: Record<string, string | string[]> }) {
  return await saveExamGraceAnswer({
    ...options,
    getSubmittedAnswer: async ({ variant, question }) => {
      const parsed = parseSubmissionBody(formData, question.type);
      if (!parsed.variant_id || !idsEqual(parsed.variant_id, variant.id)) {
        throw new HttpStatusError(400, 'The submitted variant does not match the admitted save');
      }
      return parsed.submitted_answer;
    },
  });
}

export async function saveExamGraceWorkspace(options: ExamGraceSaveOptions) {
  return await saveExamGraceAnswer({
    ...options,
    getSubmittedAnswer: async ({ variant, question }) => {
      if (
        question.workspace_image === null ||
        !question.workspace_graded_files?.length ||
        variant.workspace_id === null
      ) {
        throw new HttpStatusError(403, 'This question does not collect workspace files');
      }
      const latest = await selectOptionalLatestSubmissionRawAnswer({ variant_id: variant.id });
      return latest?.raw_submitted_answer ?? {};
    },
  });
}

export async function getExamGraceStatus(
  context: Pick<VerifiedExamGraceContext, 'assessmentInstance' | 'deadline' | 'source'>,
  now: Date,
) {
  const clientEnd = context.deadline.getTime() + EXAM_GRACE_CLIENT_DURATION_MS;
  const serverEnd = context.deadline.getTime() + EXAM_GRACE_FINALIZATION_DELAY_MS;
  const pending = await hasActiveAssessmentInstanceGraceSaves({
    assessment_instance_id: context.assessmentInstance.id,
    now,
  });
  return {
    serverNow: now.toISOString(),
    deadline: context.deadline.toISOString(),
    clientEnd: new Date(clientEnd).toISOString(),
    serverEnd: new Date(serverEnd).toISOString(),
    source: context.source,
    phase: !context.assessmentInstance.open
      ? ('finished' as const)
      : now < context.deadline
        ? ('active' as const)
        : now.getTime() < clientEnd
          ? ('grace' as const)
          : context.source === 'prairietest'
            ? ('expired' as const)
            : ('finishing' as const),
    readyToFinish: now.getTime() >= serverEnd && !pending,
  };
}

export async function finishExamGracePeriod({
  context,
  now,
  clientFingerprintId,
}: {
  context: VerifiedExamGraceContext;
  now: () => Date;
  clientFingerprintId: string;
}) {
  if (context.source === 'prairietest') return { status: 'expired' as const };
  const shouldGrade = await runInTransactionAsync(async () => {
    const instance = await lockAssessmentInstanceForExamGrace(context);
    const processingNow = now();
    if (!instance.open) return instance.grading_needed;
    if (processingNow.getTime() < context.deadline.getTime() + EXAM_GRACE_FINALIZATION_DELAY_MS) {
      return null;
    }
    await deleteExpiredAssessmentInstanceGraceSaves({
      now: processingNow,
      assessment_instance_id: instance.id,
    });
    if (
      await hasActiveAssessmentInstanceGraceSaves({
        assessment_instance_id: instance.id,
        now: processingNow,
      })
    ) {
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

export async function finishExamGraceIfEnabled(
  locals: Pick<
    ResLocalsForPage<'assessment-instance'>,
    | 'course'
    | 'course_instance'
    | 'assessment'
    | 'assessment_instance'
    | 'authz_result'
    | 'authz_data'
    | 'user'
    | 'authn_user'
    | 'req_date'
    | 'true_req_date'
  >,
  clientFingerprintId: string,
) {
  const deadline = locals.assessment_instance.date_limit;
  if (
    !deadline ||
    !(await features.enabled('exam-grace-period', {
      institution_id: locals.course.institution_id,
      course_id: locals.course.id,
      course_instance_id: locals.course_instance.id,
      user_id: locals.user.id,
    }))
  ) {
    return null;
  }
  const expiry = await resolveExamGraceDeadline({
    assessmentId: locals.assessment.id,
    assessmentInstance: locals.assessment_instance,
    userId: locals.user.id,
    examAccessEnd: locals.authz_result.exam_access_end,
  });
  if (!expiry) return null;
  return await finishExamGracePeriod({
    context: {
      assessment: locals.assessment,
      assessmentInstance: locals.assessment_instance,
      issuedAt: locals.req_date,
      deadline: expiry.deadline,
      canSave: false,
      source: expiry.source,
      reservationId: expiry.reservationId,
      credit: locals.authz_result.credit,
      mode: locals.authz_data.mode,
      userId: locals.user.id,
      authnUserId: locals.authn_user.id,
    },
    now: () => getCurrentRequestDate(locals),
    clientFingerprintId,
  });
}
