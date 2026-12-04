import { z } from 'zod';

import { selectEnrollmentsByUidsOrPendingUidsInCourseInstance } from '../../../../models/enrollment.js';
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
} from './action.js';

const LabelInputSchema = z.strictObject({
  ...COURSE_INSTANCE_INPUT,
  label_name: z
    .string()
    .min(1)
    .describe(
      'Name of an existing student label in the course instance, from "studentLabels" in its infoCourseInstance.json.',
    ),
  // The Students page takes up to 1000 students at a time.
  uids: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(1000)
    .describe(
      'UIDs of the students, as the instructor gave them, such as student@example.edu. Course data does not include UIDs.',
    ),
});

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

/** The course instance's enrollments for these UIDs; refused if one has none. */
async function selectStudents(ctx: CourseInstanceActionContext, uids: string[]) {
  const unique = [...new Set(uids)];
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
      `The course instance "${ctx.course_instance.short_name}" has no student with UID ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}. Check these UIDs with the instructor.`,
    );
  }
  return rows.map((row) => row.enrollment);
}

export const studentActions = {
  student_labels_add_students: courseInstanceAction({
    description:
      'Add students to an existing student label, as the Students page does. Labels themselves are defined in the course files.',
    courseInstanceRole: 'Student Data Editor',
    input: LabelInputSchema,
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectStudents(ctx, input.uids);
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
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectStudents(ctx, input.uids);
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
