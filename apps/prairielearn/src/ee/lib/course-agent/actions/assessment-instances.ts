import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { parseLocalDateTime } from '../../../../lib/timezones.js';
import {
  type TimeLimitBaseTime,
  selectAssessmentInstancesByIdsForAssessment,
  updateAssessmentInstancesTimeLimit,
} from '../../../../models/assessment-instance.js';

import {
  ASSESSMENT_INPUT,
  type AssessmentActionContext,
  LocalDateTimeSchema,
  assessmentAction,
  canonicalIds,
  count,
  formatLocalDateTime,
  listSome,
} from './action.js';

/** The assessment's instances with these IDs; refused if one belongs to another assessment. */
async function selectAssessmentInstances(ctx: AssessmentActionContext, instanceIds: string[]) {
  const ids = canonicalIds(instanceIds);
  const instances = await selectAssessmentInstancesByIdsForAssessment({
    assessment_id: ctx.assessment.id,
    assessment_instance_ids: ids,
  });
  const found = new Set(instances.map((instance) => instance.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new HttpStatusError(
      404,
      `The assessment "${ctx.assessment.tid}" has no assessment instance with ID ${listSome(missing)}. Find assessment instance IDs in the assessment_instances dataset, filtered by assessment_tid.`,
    );
  }
  return instances;
}

/** Maps each time-limit change mode to the underlying model update parameters. */
const TIME_LIMIT_CHANGES = {
  add_minutes: { base_time: 'date_limit', sign: 1, uses: 'minutes' },
  subtract_minutes: { base_time: 'date_limit', sign: -1, uses: 'minutes' },
  set_total_minutes: { base_time: 'start_date', sign: 1, uses: 'minutes' },
  set_remaining_minutes: { base_time: 'current_date', sign: 1, uses: 'minutes' },
  set_closing_time: { base_time: 'exact_date', sign: 0, uses: 'closing_time' },
  remove_limit: { base_time: 'null', sign: 0, uses: null },
  expire_now: { base_time: 'current_date', sign: 0, uses: null },
} satisfies Record<
  string,
  { base_time: TimeLimitBaseTime; sign: number; uses: 'minutes' | 'closing_time' | null }
>;

const TimeLimitInputSchema = z
  .strictObject({
    ...ASSESSMENT_INPUT,
    assessment_instance_ids: z
      .array(IdSchema)
      .min(1)
      .max(1000)
      .describe(
        'IDs of the assessment instances, from the id column of the assessment_instances dataset, filtered by assessment_tid.',
      ),
    change: z
      .enum([
        'add_minutes',
        'subtract_minutes',
        'set_total_minutes',
        'set_remaining_minutes',
        'set_closing_time',
        'remove_limit',
        'expire_now',
      ])
      .describe(
        'add_minutes and subtract_minutes change the time left, and apply only to assessment instances that already have a time limit. set_total_minutes sets the limit counted from when the assessment instance started. set_remaining_minutes sets it counted from now. set_closing_time sets when the assessment instance closes. remove_limit leaves the assessment instance open with no limit. expire_now ends the time at once, so the student can no longer submit answers.',
      ),
    minutes: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .optional()
      .describe(
        'How many minutes. Required for add_minutes, subtract_minutes, set_total_minutes, and set_remaining_minutes; omit for other changes.',
      ),
    closing_time: LocalDateTimeSchema.optional().describe(
      "When the assessment instances close, as a local date and time in the course instance's timezone (its display_timezone), such as 2025-05-20T15:00, with no offset. Required for set_closing_time; omit for other changes.",
    ),
    reopen_closed: z
      .boolean()
      .optional()
      .describe(
        'Whether to also reopen assessment instances that have closed, with the new limit; with remove_limit, they reopen with no limit. Without it, closed assessment instances stay closed. Cannot be set with expire_now.',
      ),
  })
  .check((ctx) => {
    const { change, minutes, closing_time } = ctx.value;
    const { uses } = TIME_LIMIT_CHANGES[change];
    if ((uses === 'minutes') !== (minutes !== undefined)) {
      ctx.issues.push({
        code: 'custom',
        input: minutes,
        path: ['minutes'],
        message:
          uses === 'minutes'
            ? `The change ${change} needs minutes.`
            : `The change ${change} does not take minutes.`,
      });
    }
    if ((uses === 'closing_time') !== (closing_time !== undefined)) {
      ctx.issues.push({
        code: 'custom',
        input: closing_time,
        path: ['closing_time'],
        message:
          uses === 'closing_time'
            ? 'The change set_closing_time needs closing_time.'
            : `The change ${change} does not take closing_time.`,
      });
    }
    if (change === 'expire_now' && ctx.value.reopen_closed) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value.reopen_closed,
        path: ['reopen_closed'],
        message: 'Cannot use reopen_closed with expire_now.',
      });
    }
  });

type TimeLimitInput = z.infer<typeof TimeLimitInputSchema>;

/** The change as the card states it, such as `Add 10 minutes to 2 assessment instances on exam1 in Fa25`. */
function describeTimeLimit(input: TimeLimitInput) {
  const n = canonicalIds(input.assessment_instance_ids).length;
  const instances = `${count(n, 'assessment instance')} on ${input.assessment_tid} in ${input.course_instance_short_name}`;
  const minutes = count(input.minutes ?? 0, 'minute');
  const sentence = {
    add_minutes: `Add ${minutes} to ${instances}`,
    subtract_minutes: `Take ${minutes} off ${instances}`,
    set_total_minutes: `Give ${instances} a time limit of ${minutes} from when ${n === 1 ? 'it' : 'they'} started`,
    set_remaining_minutes: `Give ${instances} ${minutes} from now`,
    set_closing_time: `Set ${instances} to close at ${input.closing_time && formatLocalDateTime(input.closing_time)}`,
    remove_limit: `Remove the time limit from ${instances}`,
    expire_now: `Expire ${instances} now`,
  }[input.change];
  return `${sentence}${input.reopen_closed ? `, reopening ${n === 1 ? 'it if it has' : 'any that have'} closed` : ''}`;
}

export const assessmentInstanceActions = {
  assessment_instances_set_time_limit: assessmentAction({
    description:
      "Change the time limit on assessment instances students have already started, such as extra time for one student during an exam. Can also reopen closed assessment instances. To change the limit for students who have not started, edit the assessment's access rules in the course files instead.",
    describe: describeTimeLimit,
    courseInstanceRole: 'Student Data Editor',
    input: TimeLimitInputSchema,
    run: async ({ ctx, input }) => {
      const change = TIME_LIMIT_CHANGES[input.change];
      const instances = await selectAssessmentInstances(ctx, input.assessment_instance_ids);
      const { updatedCount, reopenedCount } = await updateAssessmentInstancesTimeLimit({
        assessment_id: ctx.assessment.id,
        assessment_instance_ids: instances.map((instance) => instance.id),
        base_time: change.base_time,
        time_add: change.sign * (input.minutes ?? 0),
        exact_date:
          input.closing_time === undefined
            ? new Date()
            : // Match the Students tab: a time repeated when clocks go back is read as the later one.
              parseLocalDateTime(
                input.closing_time.length === 16 ? `${input.closing_time}:00` : input.closing_time,
                ctx.course_instance.display_timezone,
              ),
        reopen_closed: input.reopen_closed ?? false,
        authn_user_id: ctx.user.id,
      });
      if (updatedCount === 0) {
        const one = instances.length === 1;
        if (input.change === 'expire_now') {
          throw new HttpStatusError(
            400,
            `${one ? 'This assessment instance is' : 'These assessment instances are'} already closed, so expire_now does nothing.`,
          );
        }
        const reopenable = instances.filter((instance) => instance.open || input.reopen_closed);
        throw new HttpStatusError(
          400,
          reopenable.length === 0 || change.base_time !== 'date_limit'
            ? `${one ? 'This assessment instance is' : 'These assessment instances are'} closed, so the change does nothing. Set reopen_closed to reopen ${one ? 'it' : 'them'}.`
            : `${reopenable.length === 1 ? 'This assessment instance has' : 'These assessment instances have'} no time limit to add to or subtract from. Use set_remaining_minutes or set_total_minutes instead.`,
        );
      }
      const unchanged = instances.length - updatedCount;
      return {
        summary: [
          `Changed the time limit on ${count(updatedCount, 'assessment instance')}`,
          reopenedCount > 0 && `, reopening ${reopenedCount} that had closed`,
          unchanged > 0 &&
            `, and left ${count(unchanged, 'assessment instance')} as ${unchanged === 1 ? 'it was' : 'they were'}`,
          '.',
        ]
          .filter(Boolean)
          .join(''),
      };
    },
  }),
};
