import { z } from 'zod';

import { callRow, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';
import { DateFromISOString, IdSchema } from '@prairielearn/zod';

import { resolveModernAssessmentAccess } from './assessment-access-control/authz.js';
import type { SubmissionGracePeriodSource } from './client/submission-grace-period.js';
import {
  type Assessment,
  type AssessmentInstance,
  AssessmentInstanceSchema,
  AssessmentSchema,
  type EnumMode,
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

export interface SubmissionGracePeriodContext {
  assessment: Assessment;
  assessmentInstance: AssessmentInstance;
  deadline: Date;
  source: SubmissionGracePeriodSource;
  reservationId: string | null;
  userId: string;
  authnUserId: string;
}

export interface SubmissionGracePeriodSaveAccess {
  credit: number | null;
  mode: EnumMode;
  needsLockdownBrowser: boolean;
  password: string | null;
}

export function isSubmissionGracePeriodEnabled(
  locals: Pick<ResLocalsForPage<'course-instance'>, 'course' | 'course_instance' | 'user'>,
) {
  // Use the effective student for the grace period, including when an instructor is acting as that student.
  return features.enabled('submission-grace-period', {
    institution_id: locals.course.institution_id,
    course_id: locals.course.id,
    course_instance_id: locals.course_instance.id,
    user_id: locals.user.id,
  });
}

function effectiveDeadline(dateLimit: Date | null, examAccessEnd: Date | null) {
  if (examAccessEnd !== null && (dateLimit === null || examAccessEnd <= dateLimit)) {
    return { deadline: examAccessEnd, source: 'prairietest' as const };
  }
  if (dateLimit !== null) return { deadline: dateLimit, source: 'assessment' as const };
  return null;
}

export async function resolveSubmissionGracePeriodDeadline({
  assessmentId,
  assessmentInstance,
  userId,
  uid,
  asOf,
}: {
  assessmentId: string;
  assessmentInstance: Pick<AssessmentInstance, 'date' | 'date_limit'>;
  userId: string;
  uid: string;
  asOf: Date;
}) {
  const reservation = await queryOptionalRow(
    sql.select_optional_reservation,
    {
      assessment_id: assessmentId,
      user_id: userId,
      uid,
      reference_date: assessmentInstance.date,
      as_of: asOf,
    },
    ReservationSchema,
  );
  // Ordinary access drops expired reservations. Keep the reservation even when the native limit
  // comes first, so a proctor shortening it can change which deadline controls the exam.
  const expiry = effectiveDeadline(assessmentInstance.date_limit, reservation?.access_end ?? null);
  return expiry === null ? null : { ...expiry, reservationId: reservation?.id ?? null };
}

export async function selectOptionalSubmissionGracePeriodInstance({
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
export async function selectOptionalSubmissionGracePeriodAccess(
  locals: ResLocalsForPage<'course-instance'>,
  assessmentInstanceId: string,
  ip: string | undefined,
) {
  const userId = locals.user.id;
  const instance = await selectOptionalSubmissionGracePeriodInstance({
    courseId: locals.course.id,
    courseInstanceId: locals.course_instance.id,
    assessmentInstanceId,
    userId,
  });
  if (instance?.assessment.type !== 'Exam') return null;
  const { assessment, assessment_instance: assessmentInstance } = instance;
  const expiry = await resolveSubmissionGracePeriodDeadline({
    assessmentId: assessment.id,
    assessmentInstance,
    userId,
    uid: locals.user.uid,
    asOf: locals.req_date,
  });
  if (expiry && assessmentInstance.date && expiry.deadline < assessmentInstance.date) return null;
  const expired = expiry !== null && expiry.deadline <= locals.req_date;
  // Clamp to `assessmentInstance.date` so 0-minute timed exams (`date_limit === date`)
  // evaluate access at the start instant instead of failing before instance creation.
  const date = expired
    ? new Date(
        Math.max(expiry.deadline.getTime() - 1, assessmentInstance.date?.getTime() ?? -Infinity),
      )
    : locals.req_date;
  if (assessmentInstance.date && date < assessmentInstance.date) return null;
  let mode = locals.authz_data.mode;
  let needsLockdownBrowser = false;
  if (expired) {
    const reservation = await selectActiveReservationInfo({ ip, date, authn_user_id: userId });
    // Preserve active Exam-mode isolation if the current request is already in Exam mode.
    mode = locals.authz_data.mode === 'Exam' || reservation.exam_mode ? 'Exam' : 'Public';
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
  if (!expiry) {
    return assessmentInstance.open && access.authorized && access.active && !authorizedExpiry
      ? { deadline: null, password: access.password }
      : null;
  }
  const canSave =
    access.authorized &&
    access.active &&
    authorizedExpiry?.source === expiry.source &&
    authorizedExpiry.deadline.getTime() === expiry.deadline.getTime();
  // An expired native timed exam can still be closed and graded even when the due date
  // passed before `date_limit` (making historical `access.active` false), matching
  // `isExpiredTimeLimitFinish`. Keep save eligibility gated on `canSave`.
  const canFinishExpiredNativeExam =
    expired &&
    access.authorized &&
    expiry.source === 'assessment' &&
    authorizedExpiry?.source === 'assessment' &&
    authorizedExpiry.deadline.getTime() === expiry.deadline.getTime();
  if (!canSave && !canFinishExpiredNativeExam) {
    return null;
  }
  return {
    assessment,
    assessmentInstance,
    userId,
    authnUserId: locals.authn_user.id,
    ...expiry,
    saveAccess: canSave
      ? {
          credit: access.credit,
          mode,
          needsLockdownBrowser,
          password: access.password,
        }
      : null,
  };
}

export async function isSubmissionGracePeriodDeadlineCurrent(
  context: SubmissionGracePeriodContext,
) {
  let reservation: z.infer<typeof ReservationSchema> | null = null;
  if (context.reservationId !== null) {
    // Intentionally re-reads the selected reservation without locking pt_reservations
    // (FOR SHARE), accepting narrow races with concurrent PrairieTest edits.
    reservation = await queryOptionalRow(
      sql.select_optional_reservation_by_id,
      { reservation_id: context.reservationId },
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
