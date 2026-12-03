import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import type { Enrollment } from '../../../../lib/db-types.js';
import type { ServerJobLogger } from '../../../../lib/server-jobs.js';
import { type InviteCounts, processInvitations } from '../../../../lib/student-sync.js';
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
} from './action.js';

/** The inputs that name students: enrollment IDs from course data, or UIDs from the instructor. */
export const STUDENTS_INPUT = {
  enrollment_ids: z
    .array(IdSchema)
    .min(1)
    .max(1000)
    .optional()
    .describe(
      'Enrollment IDs of the students, from the enrollment_id column of the students dataset. Give these or uids.',
    ),
  uids: z
    .array(z.email())
    .min(1)
    .max(1000)
    .optional()
    .describe(
      'UIDs of the students, as the instructor gave them, such as student@example.edu. Course data does not include UIDs. Give these or enrollment_ids.',
    ),
};

interface StudentsInput {
  enrollment_ids?: string[];
  uids?: string[];
}

/** How many students the input names, for the card. */
export function countStudents(input: StudentsInput) {
  return count(new Set(input.enrollment_ids ?? input.uids).size, 'student');
}

function list(items: string[]) {
  return `${items.slice(0, 20).join(', ')}${items.length > 20 ? ', …' : ''}`;
}

/**
 * The enrollments the input names, all in the course instance. Refused unless it names students
 * exactly one way, or if one is not found; with `joinedOnly`, also if one has no user yet.
 */
export async function selectNamedEnrollments(
  ctx: CourseInstanceActionContext,
  input: StudentsInput,
  { joinedOnly = false } = {},
): Promise<Enrollment[]> {
  const where = `The course instance "${ctx.course_instance.short_name}"`;
  if ((input.enrollment_ids === undefined) === (input.uids === undefined)) {
    throw new CourseActionError('Name the students with either enrollment_ids or uids.');
  }
  let enrollments: Enrollment[];
  if (input.enrollment_ids) {
    const ids = [...new Set(input.enrollment_ids)];
    enrollments = await selectEnrollmentsByIdsInCourseInstance({
      ids,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Viewer'],
      authzData: ctx.authz_data,
    });
    const found = new Set(enrollments.map((enrollment) => enrollment.id));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new CourseActionError(
        `${where} has no enrollment with ID ${list(missing)}. Find enrollment IDs in the students dataset, filtered by course_instance_short_name.`,
      );
    }
  } else {
    const uids = [...new Set(input.uids)];
    const rows = await selectEnrollmentsByUidsOrPendingUidsInCourseInstance({
      uids,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Viewer'],
      authzData: ctx.authz_data,
    });
    const found = new Set(rows.map((row) => row.uid));
    const missing = uids.filter((uid) => !found.has(uid));
    if (missing.length > 0) {
      throw new CourseActionError(
        `${where} has no student with UID ${list(missing)}. Check these UIDs with the instructor.`,
      );
    }
    enrollments = rows.map((row) => row.enrollment);
  }
  const pending = enrollments.filter((enrollment) => enrollment.user_id === null);
  if (joinedOnly && pending.length > 0) {
    // Students are named as the request named them, so the agent sees no UID it was not given.
    throw new CourseActionError(
      `${count(pending.length, 'student')} in the request ${pending.length === 1 ? 'has' : 'have'} not accepted their invitation yet, so this cannot include them: ${list(pending.map((enrollment) => (input.uids ? (enrollment.pending_uid ?? enrollment.id) : enrollment.id)))}. Leave them out of the request.`,
    );
  }
  return enrollments;
}

const LabelInputSchema = z.strictObject({
  ...COURSE_INSTANCE_INPUT,
  label_name: z
    .string()
    .min(1)
    .describe(
      'Name of an existing student label in the course instance, from "studentLabels" in its infoCourseInstance.json, which is label_name in the student_label_members dataset.',
    ),
  ...STUDENTS_INPUT,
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

const InviteInputSchema = z.strictObject({
  ...COURSE_INSTANCE_INPUT,
  // The Students page takes up to 1000 UIDs at a time.
  uids: z
    .array(z.email())
    .min(1)
    .max(1000)
    .describe(
      'UIDs of the students, as the instructor gave them, such as student@example.edu. Course data does not include UIDs.',
    ),
});

export const studentActions = {
  students_invite: courseInstanceAction({
    description:
      "Invite students to the course instance by UID, as the Students page's invite does. Each person joins by accepting the invitation in PrairieLearn; no email is sent. Course staff, and students who are already joined, invited, blocked, or removed, are skipped.",
    describe: (input) =>
      `Invite ${count(new Set(input.uids).size, 'student')} to ${input.course_instance_short_name}`,
    requiredRole: ['Student Data Editor'],
    input: InviteInputSchema,
    authorize: async ({ ctx }) => {
      if (!ctx.course_instance.modern_publishing) {
        throw new CourseActionError(
          'This course instance uses the older access rules, under which students cannot be invited. Tell the instructor.',
        );
      }
    },
    run: async ({ ctx, input }) => {
      const counts: InviteCounts = {
        labeledExisting: 0,
        invited: 0,
        unblocked: 0,
        reenrolled: 0,
        skippedInstructor: 0,
        skippedAlreadyInvited: 0,
        skippedAlreadyJoined: 0,
        skippedAlreadyBlocked: 0,
        skippedAlreadyRemoved: 0,
        errors: 0,
      };
      const errors: string[] = [];
      // The Students page logs each UID to a job; here only the failures are reported.
      const job: ServerJobLogger = {
        error: (message) => errors.push(message),
        warn: () => {},
        info: () => {},
        verbose: () => {},
      };
      // The same options as the Students page's invite.
      await processInvitations({
        uids: [...new Set(input.uids)],
        courseInstance: ctx.course_instance,
        authzData: ctx.authz_data,
        job,
        counts,
        skipBlocked: true,
        allowReenroll: false,
      });
      const skipped = [
        [counts.skippedInstructor, 'course staff'],
        [counts.skippedAlreadyJoined, 'already enrolled'],
        [counts.skippedAlreadyInvited, 'already invited'],
        [counts.skippedAlreadyBlocked, 'blocked'],
        [counts.skippedAlreadyRemoved, 'removed'],
      ] as const;
      const skips = skipped.filter(([n]) => n > 0).map(([n, reason]) => `${n} ${reason}`);
      return {
        summary: [
          `Invited ${count(counts.invited, 'student')}`,
          skips.length > 0 && `, and skipped ${skips.join(', ')}`,
          '.',
          errors.length > 0 &&
            ` ${count(errors.length, 'invitation')} failed: ${errors.join('; ')}`,
        ]
          .filter(Boolean)
          .join(''),
      };
    },
  }),
  student_labels_add_students: courseInstanceAction({
    description:
      'Add students to an existing student label, as the Students page does. Labels themselves are defined in the course files.',
    describe: (input) =>
      `Add ${countStudents(input)} to the label "${input.label_name}" in ${input.course_instance_short_name}`,
    requiredRole: ['Student Data Editor'],
    input: LabelInputSchema,
    authorize: async ({ ctx, input }) => {
      await selectLabel(ctx, input.label_name);
      await selectNamedEnrollments(ctx, input);
    },
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectNamedEnrollments(ctx, input);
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
    requiredRole: ['Student Data Editor'],
    input: LabelInputSchema,
    authorize: async ({ ctx, input }) => {
      await selectLabel(ctx, input.label_name);
      await selectNamedEnrollments(ctx, input);
    },
    run: async ({ ctx, input }) => {
      const label = await selectLabel(ctx, input.label_name);
      const enrollments = await selectNamedEnrollments(ctx, input);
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
