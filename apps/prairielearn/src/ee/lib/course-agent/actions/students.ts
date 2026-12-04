import { z } from 'zod';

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

import {
  COURSE_INSTANCE_INPUT,
  CourseActionError,
  type CourseInstanceActionContext,
  count,
  courseInstanceAction,
  listSome,
} from './action.js';

const LabelInputSchema = z
  .strictObject({
    ...COURSE_INSTANCE_INPUT,
    label_name: z
      .string()
      .min(1)
      .describe(
        'Name of an existing student label in the course instance, from "studentLabels" in its infoCourseInstance.json.',
      ),
    // The Students page takes up to 1000 students at a time.
    enrollment_ids: z
      .array(IdSchema)
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'The students, as enrollment_id in the students dataset of course data. Give either this or uids.',
      ),
    uids: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'UIDs of the students, as the instructor gave them, such as student@example.edu. Course data does not include UIDs. Give either this or enrollment_ids.',
      ),
  })
  .refine(
    (input) => !!input.enrollment_ids !== !!input.uids,
    'Give the students as either enrollment_ids or uids, not both.',
  );

async function selectLabel(ctx: CourseInstanceActionContext, name: string) {
  const labels = await selectStudentLabelsInCourseInstance(ctx.course_instance);
  const label = labels.find((candidate) => candidate.name === name);
  if (!label) {
    throw new CourseActionError(
      labels.length > 0
        ? `The course instance "${ctx.course_instance.short_name}" has no student label named "${name}". Its labels are: ${labels.map((l) => `"${l.name}"`).join(', ')}.`
        : `The course instance "${ctx.course_instance.short_name}" has no student labels. Add one to "studentLabels" in its infoCourseInstance.json first.`,
    );
  }
  return label;
}

/** The course instance's enrollments for these students; refused if one is not there. */
async function selectStudents(
  ctx: CourseInstanceActionContext,
  input: { enrollment_ids?: string[]; uids?: string[] },
) {
  if (input.enrollment_ids) {
    const ids = [...new Set(input.enrollment_ids)];
    const enrollments = await selectEnrollmentsByIdsInCourseInstance({
      ids,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Editor'],
      authzData: ctx.authz_data,
    });
    const found = new Set(enrollments.map((enrollment) => enrollment.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new CourseActionError(
        `The course instance "${ctx.course_instance.short_name}" has no student with enrollment_id ${listSome(missing)}. Use enrollment_id from the students dataset for this course instance.`,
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
    throw new CourseActionError(
      `The course instance "${ctx.course_instance.short_name}" has no student with UID ${listSome(missing)}. Check these UIDs with the instructor.`,
    );
  }
  return rows.map((row) => row.enrollment);
}

async function selectLabelAndStudents({
  ctx,
  input,
}: {
  ctx: CourseInstanceActionContext;
  input: z.infer<typeof LabelInputSchema>;
}) {
  return {
    label: await selectLabel(ctx, input.label_name),
    enrollments: await selectStudents(ctx, input),
  };
}

export const studentActions = {
  student_labels_add_students: courseInstanceAction({
    description:
      'Add students to an existing student label, as the Students page does. Labels themselves are defined in the course files.',
    courseInstanceRole: 'Student Data Editor',
    input: LabelInputSchema,
    resolve: selectLabelAndStudents,
    run: async ({ ctx, targets: { label, enrollments } }) => {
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
    courseInstanceRole: 'Student Data Editor',
    input: LabelInputSchema,
    resolve: selectLabelAndStudents,
    run: async ({ ctx, targets: { label, enrollments } }) => {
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
