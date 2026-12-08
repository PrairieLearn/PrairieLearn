import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import {
  selectEnrollmentsByIdsInCourseInstance,
  selectEnrollmentsByUidsOrPendingUidsInCourseInstance,
} from '../../../../models/enrollment.js';
import { MAX_LABEL_UIDS } from '../../../../schemas/infoCourseInstance.js';

import { type CourseInstanceActionContext, canonicalIds, count, listSome } from './action.js';

/** The inputs that name students: enrollment IDs or UIDs. */
export const STUDENTS_INPUT = {
  // The Students page takes up to MAX_LABEL_UIDS students at a time.
  enrollment_ids: z
    .array(IdSchema)
    .min(1)
    .max(MAX_LABEL_UIDS)
    .optional()
    .describe('Enrollment IDs of the students. Give either this or uids.'),
  uids: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(MAX_LABEL_UIDS)
    .optional()
    .describe(
      'UIDs of the students (for example, student@example.edu). Give either this or enrollment_ids.',
    ),
};

interface StudentsInput {
  enrollment_ids?: string[];
  uids?: string[];
}

/** For a schema with `STUDENTS_INPUT` that needs students, named exactly one way. */
export const STUDENTS_NAMED_ONE_WAY = [
  (input: StudentsInput) => !!input.enrollment_ids !== !!input.uids,
  'Give the students as either enrollment_ids or uids, not both.',
] as const;

/** How many students the input names, for the card, such as `3 students`. */
export function countStudents(input: StudentsInput) {
  const n = input.enrollment_ids
    ? canonicalIds(input.enrollment_ids).length
    : new Set(input.uids).size;
  return count(n, 'student');
}

/**
 * The course instance's enrollments for the students the input names; refused if any is not
 * there. With `withUserOnly`, also refuses enrollments with `user_id === null` (invited/rejected).
 * Although the DB and `authz-data.ts` support publishing extensions on invited enrollments, the
 * Publishing page inner-joins `users` when adding and listing extensions, so `withUserOnly` keeps
 * the agent from creating extensions that are hidden from the Publishing page UI.
 */
export async function selectStudents(
  ctx: CourseInstanceActionContext,
  input: StudentsInput,
  { withUserOnly = false } = {},
) {
  const enrollments = await selectNamedEnrollments(ctx, input);
  const withoutUser = enrollments.filter((enrollment) => enrollment.user_id === null);
  if (withUserOnly && withoutUser.length > 0) {
    // Students are named as the request named them, so the agent sees no UID it was not given.
    throw new HttpStatusError(
      400,
      `${count(withoutUser.length, 'student')} in the request ${withoutUser.length === 1 ? 'has' : 'have'} not joined the course instance, so this cannot include them: ${listSome(withoutUser.map((enrollment) => (input.uids ? (enrollment.pending_uid ?? enrollment.id) : enrollment.id)))}. Leave them out of the request.`,
    );
  }
  return enrollments;
}

async function selectNamedEnrollments(ctx: CourseInstanceActionContext, input: StudentsInput) {
  if (input.enrollment_ids) {
    const ids = canonicalIds(input.enrollment_ids);
    const enrollments = await selectEnrollmentsByIdsInCourseInstance({
      ids,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Editor'],
      authzData: ctx.authz_data,
    });
    const found = new Set(enrollments.map((enrollment) => enrollment.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new HttpStatusError(
        404,
        `The course instance "${ctx.course_instance.short_name}" has no student with enrollment_id ${listSome(missing)}.`,
      );
    }
    return enrollments;
  }
  const unique = [...new Set(input.uids)];
  const rows = await selectEnrollmentsByUidsOrPendingUidsInCourseInstance({
    uids: unique,
    courseInstance: ctx.course_instance,
    requiredRole: ['Student Data Editor'],
    authzData: ctx.authz_data,
  });
  const found = new Set(rows.map((row) => row.uid));
  const missing = unique.filter((uid) => !found.has(uid));
  if (missing.length > 0) {
    throw new HttpStatusError(
      404,
      `The course instance "${ctx.course_instance.short_name}" has no student with UID ${listSome(missing)}.`,
    );
  }
  return rows.map((row) => row.enrollment);
}
