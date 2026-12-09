import { z } from 'zod';

import { callRow, loadSqlEquiv, queryOptionalRow, queryRows } from '@prairielearn/postgres';
import { DateFromISOString, IdSchema } from '@prairielearn/zod';

import { resolveModernAssessmentAccess } from './assessment-access-control/authz.js';
import {
  SUBMISSION_GRACE_SERVER_DURATION_MS,
  type SubmissionGraceSource,
} from './client/submission-grace.js';
import {
  type Assessment,
  type AssessmentInstance,
  AssessmentInstanceSchema,
  AssessmentSchema,
  SprocAuthzAssessmentSchema,
} from './db-types.js';
import { selectActiveReservationInfo } from './exam-mode.js';
import { features } from './features/index.js';
import { idsEqual } from './id.js';
import type { ResLocalsForPage } from './res-locals.js';

const sql = loadSqlEquiv(import.meta.url);

const ReservationSchema = z.object({
  id: IdSchema,
  access_start: DateFromISOString,
  access_end: DateFromISOString,
});

export interface SubmissionGraceContext {
  assessment: Assessment;
  assessmentInstance: AssessmentInstance;
  deadline: Date;
  source: SubmissionGraceSource;
  reservationId: string | null;
  userId: string;
  authnUserId: string;
}

// Use the effective student for grace, including when an instructor is acting as that student.
export function isSubmissionGraceEnabled(
  locals: Pick<ResLocalsForPage<'course-instance'>, 'course' | 'course_instance' | 'user'>,
) {
  return features.enabled('submission-grace-period', {
    institution_id: locals.course.institution_id,
    course_id: locals.course.id,
    course_instance_id: locals.course_instance.id,
    user_id: locals.user.id,
  });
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

export async function resolveSubmissionGraceDeadline({
  assessmentId,
  assessmentInstance,
  userId,
  examAccessEnd,
  asOf,
}: {
  assessmentId: string;
  assessmentInstance: Pick<AssessmentInstance, 'date' | 'date_limit' | 'mode'>;
  userId: string;
  examAccessEnd: Date | null;
  asOf?: Date;
}) {
  const reservation =
    asOf || examAccessEnd !== null || assessmentInstance.mode === 'Exam'
      ? await queryOptionalRow(
          sql.select_optional_reservation,
          {
            assessment_id: assessmentId,
            user_id: userId,
            reservation_id: null,
            exam_access_end: examAccessEnd,
            date_limit: assessmentInstance.date_limit,
            reference_date: examAccessEnd === null ? assessmentInstance.date : null,
            as_of: asOf ?? null,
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
    deadline <= now && now.getTime() < deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS;
  // For untimed attempts started in Public mode, we skip the PrairieTest lookup.
  // If the student later uses a reservation, idle cleanup could close the attempt
  // during its final saving minute. We accept that unlikely overlap.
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
    if (!(await features.enabled('submission-grace-period', context))) continue;
    const expiry = await resolveSubmissionGraceDeadline({
      assessmentId: assessmentInstance.assessment_id,
      assessmentInstance,
      userId: context.user_id,
      examAccessEnd: null,
    });
    if (expiry && isWithinWindow(expiry.deadline)) return true;
  }
  return false;
}

export async function selectOptionalSubmissionGraceInstance({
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

/** Use ordinary student access at the last instant of editing, even after a reservation ends. */
export async function selectOptionalSubmissionGraceAccess(
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  ip: string | undefined,
) {
  const userId = locals.user.id;
  const instance = await selectOptionalSubmissionGraceInstance({
    courseId: locals.course.id,
    courseInstanceId: locals.course_instance.id,
    assessmentInstanceId,
    userId,
  });
  if (instance?.assessment.type !== 'Exam') return null;
  const { assessment, assessment_instance: assessmentInstance } = instance;
  const expiry = await resolveSubmissionGraceDeadline({
    assessmentId: assessment.id,
    assessmentInstance,
    userId,
    examAccessEnd: null,
    asOf: locals.req_date,
  });
  const expired = expiry !== null && expiry.deadline <= locals.req_date;
  const date = expired ? new Date(expiry.deadline.getTime() - 1) : locals.req_date;
  if (assessmentInstance.date && date < assessmentInstance.date) return null;
  let mode = locals.authz_data.mode;
  let needsLockdownBrowser = false;
  if (expired) {
    const reservation = await selectActiveReservationInfo({ ip, date, authn_user_id: userId });
    mode = reservation.exam_mode ? 'Exam' : 'Public';
    // Staff acting as a student keep the same browser exemption they have during the exam.
    needsLockdownBrowser =
      reservation.requires_lockdown_browser &&
      idsEqual(locals.authn_user.id, userId) &&
      !locals.lockdown_browser;
  }
  const authzData = { ...locals.authz_data, mode };
  const access = assessment.modern_access_control
    ? await resolveModernAssessmentAccess({
        assessment,
        userId,
        courseInstance: locals.course_instance,
        authzData,
        reqDate: date,
      })
    : await callRow(
        'authz_assessment',
        [assessment.id, authzData, date],
        SprocAuthzAssessmentSchema.pick({
          authorized: true,
          active: true,
          credit: true,
          password: true,
          exam_access_end: true,
        }),
      );
  const authorizedExpiry = effectiveDeadline(assessmentInstance.date_limit, access.exam_access_end);
  if (!access.authorized || !access.active) return null;
  if (!expiry) {
    return assessmentInstance.open && !authorizedExpiry
      ? { deadline: null, password: access.password }
      : null;
  }
  if (
    authorizedExpiry?.source !== expiry.source ||
    authorizedExpiry.deadline.getTime() !== expiry.deadline.getTime()
  ) {
    return null;
  }
  return {
    assessment,
    assessmentInstance,
    userId,
    authnUserId: locals.authn_user.id,
    ...expiry,
    credit: access.credit,
    mode,
    needsLockdownBrowser,
    password: access.password,
  };
}

export async function isSubmissionGraceDeadlineCurrent(context: SubmissionGraceContext) {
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
        as_of: null,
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
