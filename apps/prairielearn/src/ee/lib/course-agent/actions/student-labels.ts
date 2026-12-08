import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import {
  selectEnrollmentsByIdsInCourseInstance,
  selectEnrollmentsByUidsOrPendingUidsInCourseInstance,
} from '../../../../models/enrollment.js';
import {
  addLabelToEnrollments,
  removeLabelFromEnrollments,
  selectStudentLabelsInCourseInstance,
} from '../../../../models/student-label.js';
import { MAX_LABEL_UIDS } from '../../../../pages/instructorStudentsLabels/instructorStudentsLabels.types.js';

import {
  COURSE_INSTANCE_INPUT,
  type CourseInstanceActionContext,
  canonicalIds,
  count,
  courseInstanceAction,
  listSome,
} from './action.js';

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

const LabelInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    label_name: z
      .string()
      .min(1)
      .describe(
        'Name of an existing student label in the course instance, from "studentLabels" in its infoCourseInstance.json.',
      ),
    ...STUDENTS_INPUT,
  })
  .refine(...STUDENTS_NAMED_ONE_WAY);

async function selectLabel(ctx: CourseInstanceActionContext, name: string) {
  const labels = await selectStudentLabelsInCourseInstance(ctx.course_instance);
  const label = labels.find((candidate) => candidate.name === name);
  if (!label) {
    throw new HttpStatusError(
      404,
      labels.length > 0
        ? `The course instance "${ctx.course_instance.short_name}" has no student label named "${name}". Its labels are: ${labels.map((l) => `"${l.name}"`).join(', ')}.`
        : `The course instance "${ctx.course_instance.short_name}" has no student labels. Add one to "studentLabels" in its infoCourseInstance.json first.`,
    );
  }
  return label;
}

/**
 * The course instance's enrollments for the students the input names; refused if any is not
 * there, or, with `joinedOnly`, if any has not accepted their invitation.
 */
export async function selectStudents(
  ctx: CourseInstanceActionContext,
  input: StudentsInput,
  { joinedOnly = false } = {},
) {
  const enrollments = await selectNamedEnrollments(ctx, input);
  const pending = enrollments.filter((enrollment) => enrollment.user_id === null);
  if (joinedOnly && pending.length > 0) {
    // Students are named as the request named them, so the agent sees no UID it was not given.
    throw new HttpStatusError(
      400,
      `${count(pending.length, 'student')} in the request ${pending.length === 1 ? 'has' : 'have'} not joined the course instance, so this cannot include them: ${listSome(pending.map((enrollment) => (input.uids ? (enrollment.pending_uid ?? enrollment.id) : enrollment.id)))}. Leave them out of the request.`,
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

export const studentLabelActions = {
  student_labels_add_students: courseInstanceAction({
    description:
      'Add students to an existing student label, as the Students page does. Labels themselves are defined in the course files.',
    describe: (input) =>
      `Add ${countStudents(input)} to the label "${input.label_name}" in ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    input: LabelInputSchema,
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectStudents(ctx, input);
      const added = await addLabelToEnrollments({
        enrollments,
        label,
        authzData: ctx.authz_data,
      });
      const already = enrollments.length - added.length;
      return {
        summary: `Added ${count(added.length, 'student')} to the label "${label.name}"${already > 0 ? `, and left ${already} who already had it` : ''}.`,
      };
    },
  }),
  student_labels_remove_students: courseInstanceAction({
    description: 'Remove students from a student label, as the Students page does.',
    describe: (input) =>
      `Remove ${countStudents(input)} from the label "${input.label_name}" in ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    input: LabelInputSchema,
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectStudents(ctx, input);
      const removed = await removeLabelFromEnrollments({
        enrollments,
        label,
        authzData: ctx.authz_data,
      });
      const without = enrollments.length - removed.length;
      return {
        summary: `Removed ${count(removed.length, 'student')} from the label "${label.name}"${without > 0 ? `, and left ${without} who did not have it` : ''}.`,
      };
    },
  }),
};
