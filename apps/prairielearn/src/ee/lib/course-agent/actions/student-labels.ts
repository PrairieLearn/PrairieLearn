import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';

import {
  addLabelToEnrollments,
  removeLabelFromEnrollments,
  selectStudentLabelsInCourseInstance,
} from '../../../../models/student-label.js';

import {
  COURSE_INSTANCE_INPUT,
  type CourseInstanceActionContext,
  count,
  courseInstanceAction,
} from './action.js';
import {
  STUDENTS_INPUT,
  STUDENTS_NAMED_ONE_WAY,
  countStudents,
  selectStudents,
} from './students.js';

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
