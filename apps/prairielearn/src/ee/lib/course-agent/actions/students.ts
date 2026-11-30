import { z } from 'zod';

import type { ServerJobLogger } from '../../../../lib/server-jobs.js';
import { type InviteCounts, processInvitations } from '../../../../lib/student-sync.js';

import { COURSE_INSTANCE_INPUT, CourseActionError, count, courseInstanceAction } from './action.js';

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
};
