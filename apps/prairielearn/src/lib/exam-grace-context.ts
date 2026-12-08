import { z } from 'zod';

import { loadSqlEquiv, queryOptionalRow, queryRows } from '@prairielearn/postgres';
import { generateSignedToken, getCheckedSignedTokenData } from '@prairielearn/signed-token';
import { DateFromISOString, IdSchema } from '@prairielearn/zod';

import {
  EXAM_GRACE_SERVER_DURATION_MS,
  type ExamGraceClientContext,
  type ExamGraceSource,
} from './client/exam-grace.js';
import { config } from './config.js';
import {
  type Assessment,
  type AssessmentInstance,
  AssessmentInstanceSchema,
  AssessmentSchema,
  type Course,
  type CourseInstance,
  type EnumMode,
  EnumModeSchema,
  type User,
} from './db-types.js';
import { features } from './features/index.js';
import { idsEqual } from './id.js';
import type { ResLocalsForPage } from './res-locals.js';

const sql = loadSqlEquiv(import.meta.url);

const TokenDataSchema = z.object({
  type: z.literal('exam-grace-period'),
  assessmentInstanceId: IdSchema,
  assessmentId: IdSchema,
  courseId: IdSchema,
  courseInstanceId: IdSchema,
  userId: IdSchema,
  authnUserId: IdSchema,
  issuedAt: z.iso.datetime(),
  deadline: z.iso.datetime(),
  source: z.enum(['assessment', 'prairietest']),
  canSave: z.boolean(),
  reservationId: IdSchema.nullable(),
  credit: z.number().nullable(),
  mode: EnumModeSchema,
});

const ReservationSchema = z.object({
  id: IdSchema,
  access_start: DateFromISOString,
  access_end: DateFromISOString,
});

type ExamGraceLocals = Pick<
  ResLocalsForPage<'assessment-instance'>,
  | 'course'
  | 'course_instance'
  | 'assessment'
  | 'assessment_instance'
  | 'user'
  | 'authn_user'
  | 'authz_data'
  | 'authz_result'
  | 'req_date'
>;

export interface VerifiedExamGraceContext {
  assessment: Assessment;
  assessmentInstance: AssessmentInstance;
  issuedAt: Date;
  deadline: Date;
  source: ExamGraceSource;
  reservationId: string | null;
  canSave: boolean;
  credit: number | null;
  mode: EnumMode;
  userId: string;
  authnUserId: string;
}

export function canUseOrdinaryExamOverview({
  assessment,
  assessment_instance,
  assessment_instance_remaining_ms,
  authz_result,
}: Pick<
  ResLocalsForPage<'assessment-instance'>,
  'assessment' | 'assessment_instance' | 'assessment_instance_remaining_ms' | 'authz_result'
>) {
  if (assessment.type !== 'Exam' || !assessment_instance.open || !authz_result.authorized_edit) {
    return true;
  }
  if (assessment_instance_remaining_ms !== null && assessment_instance_remaining_ms <= 0) {
    return false;
  }
  return authz_result.active || authz_result.show_closed_assessment;
}

function effectiveDeadline(dateLimit: Date | null, examAccessEnd: Date | null) {
  if (examAccessEnd !== null && (dateLimit === null || examAccessEnd <= dateLimit)) {
    return { deadline: examAccessEnd, source: 'prairietest' as const };
  }
  if (dateLimit !== null) return { deadline: dateLimit, source: 'assessment' as const };
  return null;
}

export async function resolveExamGraceDeadline({
  assessmentId,
  assessmentInstance,
  userId,
  examAccessEnd,
}: {
  assessmentId: string;
  assessmentInstance: Pick<AssessmentInstance, 'date' | 'date_limit' | 'mode'>;
  userId: string;
  examAccessEnd: Date | null;
}) {
  const reservation =
    examAccessEnd !== null || assessmentInstance.mode === 'Exam'
      ? await queryOptionalRow(
          sql.select_optional_reservation,
          {
            assessment_id: assessmentId,
            user_id: userId,
            reservation_id: null,
            exam_access_end: examAccessEnd,
            date_limit: assessmentInstance.date_limit,
            reference_date: examAccessEnd === null ? assessmentInstance.date : null,
          },
          ReservationSchema,
        )
      : null;
  // Ordinary access drops expired reservations. Keep the reservation even when the native limit
  // comes first, so a proctor shortening it can change which deadline controls the exam.
  const expiry = effectiveDeadline(
    assessmentInstance.date_limit,
    examAccessEnd ?? reservation?.access_end ?? null,
  );
  return expiry === null ? null : { ...expiry, reservationId: reservation?.id ?? null };
}

/** The caller must hold the assessment lock through the decision to close the assessment. */
export async function shouldDeferExamAutoFinish({
  assessmentInstance,
  now,
}: {
  assessmentInstance: AssessmentInstance;
  now: Date;
}): Promise<boolean> {
  const isWithinWindow = (deadline: Date) =>
    deadline <= now && now.getTime() < deadline.getTime() + EXAM_GRACE_SERVER_DURATION_MS;
  if (
    assessmentInstance.mode !== 'Exam' &&
    (!assessmentInstance.date_limit || !isWithinWindow(assessmentInstance.date_limit))
  ) {
    return false;
  }
  const contexts = await queryRows(
    sql.select_auto_close_contexts,
    {
      assessment_id: assessmentInstance.assessment_id,
      user_id: assessmentInstance.user_id,
      group_id: assessmentInstance.team_id,
    },
    z.object({
      institution_id: IdSchema,
      course_id: IdSchema,
      course_instance_id: IdSchema,
      user_id: IdSchema,
    }),
  );
  for (const context of contexts) {
    if (!(await features.enabled('exam-grace-period', context))) continue;
    const expiry = await resolveExamGraceDeadline({
      assessmentId: assessmentInstance.assessment_id,
      assessmentInstance,
      userId: context.user_id,
      examAccessEnd: null,
    });
    if (expiry && isWithinWindow(expiry.deadline)) return true;
  }
  return false;
}

// Use the student scope so auto-finish can check the same grant without an authenticated request.
async function enabled(course: Course, courseInstance: CourseInstance, user: User) {
  return await features.enabled('exam-grace-period', {
    institution_id: course.institution_id,
    course_id: course.id,
    course_instance_id: courseInstance.id,
    user_id: user.id,
  });
}

export async function selectOptionalExamGraceInstance({
  assessmentInstanceId,
  courseId,
  courseInstanceId,
  userId,
}: {
  assessmentInstanceId: string;
  courseId: string;
  courseInstanceId: string;
  userId: string;
}) {
  return await queryOptionalRow(
    sql.select_optional_context,
    {
      assessment_instance_id: assessmentInstanceId,
      course_instance_id: courseInstanceId,
      course_id: courseId,
      user_id: userId,
    },
    z.object({ assessment_instance: AssessmentInstanceSchema, assessment: AssessmentSchema }),
  );
}

/** Returns the exam grant, or distinguishes an accessible untimed exam from one without access. */
export async function createExamGraceContext(
  locals: ExamGraceLocals,
): Promise<ExamGraceClientContext | 'untimed' | null> {
  const {
    course,
    course_instance: courseInstance,
    assessment,
    assessment_instance: assessmentInstance,
    authz_result: authzResult,
  } = locals;
  if (
    assessment.type !== 'Exam' ||
    !assessmentInstance.open ||
    !authzResult.authorized_edit ||
    !(await enabled(course, courseInstance, locals.user))
  ) {
    return null;
  }
  const expiry = await resolveExamGraceDeadline({
    assessmentId: assessment.id,
    assessmentInstance,
    userId: locals.user.id,
    examAccessEnd: authzResult.exam_access_end,
  });
  if (!expiry) return authzResult.active ? 'untimed' : null;
  const canSave = expiry.deadline > locals.req_date;
  if (canSave ? !authzResult.active : expiry.source !== 'assessment') return null;
  if (authzResult.exam_access_end !== null && expiry.reservationId === null) return null;

  const token = generateSignedToken(
    {
      type: 'exam-grace-period',
      assessmentInstanceId: assessmentInstance.id,
      assessmentId: assessment.id,
      courseId: course.id,
      courseInstanceId: courseInstance.id,
      userId: locals.user.id,
      authnUserId: locals.authn_user.id,
      issuedAt: locals.req_date.toISOString(),
      deadline: expiry.deadline.toISOString(),
      source: expiry.source,
      canSave,
      reservationId: expiry.reservationId,
      credit: authzResult.credit,
      mode: locals.authz_data.mode,
    } satisfies z.input<typeof TokenDataSchema>,
    config.secretKey,
  );
  return {
    token,
    deadline: expiry.deadline.toISOString(),
    source: expiry.source,
    canSave,
    assessmentInstanceId: assessmentInstance.id,
    courseInstanceId: courseInstance.id,
  };
}

export async function isExamGraceDeadlineCurrent(context: VerifiedExamGraceContext) {
  let reservation: z.infer<typeof ReservationSchema> | null = null;
  if (context.reservationId !== null) {
    reservation = await queryOptionalRow(
      sql.select_optional_reservation,
      {
        assessment_id: context.assessmentInstance.assessment_id,
        user_id: context.userId,
        reservation_id: context.reservationId,
        exam_access_end: null,
        date_limit: null,
        reference_date: null,
      },
      ReservationSchema,
    );
    if (!reservation || reservation.access_start > context.deadline) return false;
  }
  const expiry = effectiveDeadline(
    context.assessmentInstance.date_limit,
    reservation?.access_end ?? null,
  );
  return (
    expiry?.source === context.source && expiry.deadline.getTime() === context.deadline.getTime()
  );
}

/** Checks this capability against current ownership and the current exam deadline. */
export async function verifyExamGraceContext({
  token,
  assessmentInstanceId,
  course,
  courseInstance,
  user,
  authnUser,
}: {
  token: string;
  assessmentInstanceId: string;
  course: Course;
  courseInstance: CourseInstance;
  user: User;
  authnUser: User;
}): Promise<VerifiedExamGraceContext | null> {
  const parsed = TokenDataSchema.safeParse(getCheckedSignedTokenData(token, config.secretKey));
  if (!parsed.success) return null;
  const data = parsed.data;
  if (
    !idsEqual(data.assessmentInstanceId, assessmentInstanceId) ||
    !idsEqual(data.courseId, course.id) ||
    !idsEqual(data.courseInstanceId, courseInstance.id) ||
    !idsEqual(data.userId, user.id) ||
    !idsEqual(data.authnUserId, authnUser.id) ||
    !(await enabled(course, courseInstance, user))
  ) {
    return null;
  }
  const current = await selectOptionalExamGraceInstance({
    assessmentInstanceId: data.assessmentInstanceId,
    courseInstanceId: courseInstance.id,
    courseId: course.id,
    userId: user.id,
  });
  if (current?.assessment.type !== 'Exam' || !idsEqual(current.assessment.id, data.assessmentId)) {
    return null;
  }

  const context = {
    assessment: current.assessment,
    assessmentInstance: current.assessment_instance,
    issuedAt: new Date(data.issuedAt),
    deadline: new Date(data.deadline),
    source: data.source,
    reservationId: data.reservationId,
    canSave: data.canSave,
    credit: data.credit,
    mode: data.mode,
    userId: user.id,
    authnUserId: authnUser.id,
  };
  return (await isExamGraceDeadlineCurrent(context)) ? context : null;
}
