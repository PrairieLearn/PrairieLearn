import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import {
  setAssessmentInstancePoints,
  setAssessmentInstanceScore,
} from '../../../../lib/assessment.js';
import * as ltiOutcomes from '../../../../lib/ltiOutcomes.js';
import { updateInstanceQuestionScore } from '../../../../lib/manualGrading.js';
import { parseLocalDateTime } from '../../../../lib/timezones.js';
import {
  type TimeLimitBaseTime,
  selectAssessmentInstanceById,
  selectAssessmentInstancesByIdsForAssessment,
  updateAssessmentInstancesTimeLimit,
} from '../../../../models/assessment-instance.js';
import { selectInstanceQuestionsByIdsForAssessment } from '../../../../models/instance-question.js';

import {
  ASSESSMENT_INPUT,
  type AssessmentActionContext,
  CourseActionError,
  LocalDateTimeSchema,
  assessmentAction,
  count,
  formatLocalDateTime,
} from './action.js';

/** The assessment's attempts with these IDs; refused if one belongs to another assessment. */
async function selectAttempts(ctx: AssessmentActionContext, attemptIds: string[]) {
  const ids = [...new Set(attemptIds)];
  const attempts = await selectAssessmentInstancesByIdsForAssessment({
    assessment_id: ctx.assessment.id,
    assessment_instance_ids: ids,
  });
  const found = new Set(attempts.map((attempt) => attempt.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new CourseActionError(
      `The assessment "${ctx.assessment.tid}" has no attempt with ID ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}. Find attempt IDs in the assessment_instances dataset, filtered by assessment_tid.`,
    );
  }
  return attempts;
}

/** The assessment's instance question with this ID; refused if it belongs to another assessment. */
async function selectQuestion(ctx: AssessmentActionContext, instanceQuestionId: string) {
  const question = (
    await selectInstanceQuestionsByIdsForAssessment({
      assessment_id: ctx.assessment.id,
      instance_question_ids: [instanceQuestionId],
    })
  ).at(0);
  if (!question) {
    throw new CourseActionError(
      `The assessment "${ctx.assessment.tid}" has no question in an attempt with ID ${instanceQuestionId}. Find the IDs in the instance_questions dataset, filtered by assessment_tid.`,
    );
  }
  return question;
}

const round = (value: number | null) => Number((value ?? 0).toFixed(2));

const QuestionPointsSchema = z.number().min(-100_000).max(100_000);
const QuestionPercentSchema = z.number().min(-1000).max(1000);

const SetQuestionScoreInputSchema = z.strictObject({
  ...ASSESSMENT_INPUT,
  instance_question_id: IdSchema.describe(
    'ID of the question in the attempt, from the id column of the instance_questions dataset, filtered by assessment_tid.',
  ),
  points: QuestionPointsSchema.optional().describe(
    'The new total points for the question. Automatic points stay as they are and manual points make up the difference.',
  ),
  score_perc: QuestionPercentSchema.optional().describe(
    "The new total score as a percentage of the question's maximum points. Automatic points stay as they are and manual points make up the difference.",
  ),
  manual_points: QuestionPointsSchema.optional().describe(
    'The new points from manual grading. Instead of a total, give this or manual_score_perc, auto_points or auto_score_perc, or one of each, to set one part without changing the other.',
  ),
  manual_score_perc: QuestionPercentSchema.optional().describe(
    "The new manual grading score as a percentage of the question's maximum manual points.",
  ),
  auto_points: QuestionPointsSchema.optional().describe('The new points from automatic grading.'),
  auto_score_perc: QuestionPercentSchema.optional().describe(
    "The new automatic grading score as a percentage of the question's maximum automatic points.",
  ),
  feedback: z
    .string()
    .max(10_000)
    .optional()
    .describe(
      "Feedback for the student, in Markdown, shown with the student's last submission as on the manual grading page. It replaces earlier manual grading feedback.",
    ),
});

type SetQuestionScoreInput = z.infer<typeof SetQuestionScoreInputSchema>;

/** Refuses a request that sets the score more than one way, which `updateInstanceQuestionScore` cannot apply. */
function checkOneScore(input: SetQuestionScoreInput) {
  const given = (...keys: (keyof SetQuestionScoreInput)[]) =>
    keys.filter((key) => input[key] !== undefined).length;
  const total = given('points', 'score_perc');
  const manual = given('manual_points', 'manual_score_perc');
  const auto = given('auto_points', 'auto_score_perc');
  const valid = total === 1 ? manual + auto === 0 : manual <= 1 && auto <= 1 && manual + auto > 0;
  if (!valid) {
    throw new CourseActionError(
      'Set the score one way: points or score_perc for the total; or manual_points or manual_score_perc, auto_points or auto_score_perc, or one of each, for the parts.',
    );
  }
}

/** The new score as the card states it, such as `3 points` or `80% manual`. */
function describeScore(input: SetQuestionScoreInput) {
  const parts = [
    input.points !== undefined && `${input.points} points`,
    input.score_perc !== undefined && `${input.score_perc}%`,
    input.manual_points !== undefined && `${input.manual_points} manual points`,
    input.manual_score_perc !== undefined && `${input.manual_score_perc}% manual`,
    input.auto_points !== undefined && `${input.auto_points} automatic points`,
    input.auto_score_perc !== undefined && `${input.auto_score_perc}% automatic`,
  ].filter(Boolean);
  return parts.join(' and ');
}

/** How the time limit button on the assessment's Students tab turns each change into an update. */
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

const TimeLimitInputSchema = z.strictObject({
  ...ASSESSMENT_INPUT,
  assessment_instance_ids: z
    .array(IdSchema)
    .min(1)
    .max(1000)
    .describe(
      'IDs of the attempts, from the id column of the assessment_instances dataset, filtered by assessment_tid.',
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
      'add_minutes and subtract_minutes change the time left, and apply only to attempts that already have a time limit. set_total_minutes sets the limit counted from when the attempt started. set_remaining_minutes sets it counted from now. set_closing_time sets when the attempt closes. remove_limit leaves the attempt open with no limit. expire_now ends the time at once, so the student can no longer submit answers.',
    ),
  minutes: z
    .number()
    .int()
    .positive()
    .max(100_000)
    .optional()
    .describe(
      'How many minutes. Required for add_minutes, subtract_minutes, set_total_minutes, and set_remaining_minutes.',
    ),
  closing_time: LocalDateTimeSchema.optional().describe(
    "When the attempts close, as a local date and time in the course instance's timezone (its display_timezone), such as 2025-05-20T15:00, with no offset. Required for set_closing_time.",
  ),
  reopen_closed: z
    .boolean()
    .optional()
    .describe(
      'Whether to also reopen attempts that have closed, with the new limit; with remove_limit, they reopen with no limit. Without it, closed attempts stay closed.',
    ),
});

type TimeLimitInput = z.infer<typeof TimeLimitInputSchema>;

function checkTimeLimitInput(input: TimeLimitInput) {
  const { uses } = TIME_LIMIT_CHANGES[input.change];
  if ((uses === 'minutes') !== (input.minutes !== undefined)) {
    throw new CourseActionError(
      uses === 'minutes'
        ? `The change ${input.change} needs minutes.`
        : `The change ${input.change} does not take minutes.`,
    );
  }
  if ((uses === 'closing_time') !== (input.closing_time !== undefined)) {
    throw new CourseActionError(
      uses === 'closing_time'
        ? 'The change set_closing_time needs closing_time.'
        : `The change ${input.change} does not take closing_time.`,
    );
  }
}

/** The change as the card states it, such as `Add 10 minutes to 2 attempts on exam1`. */
function describeTimeLimit(input: TimeLimitInput) {
  const n = new Set(input.assessment_instance_ids).size;
  const attempts = `${count(n, 'attempt')} on ${input.assessment_tid}`;
  const minutes = count(input.minutes ?? 0, 'minute');
  const sentence = {
    add_minutes: `Add ${minutes} to ${attempts}`,
    subtract_minutes: `Take ${minutes} off ${attempts}`,
    set_total_minutes: `Give ${attempts} a time limit of ${minutes} from when ${n === 1 ? 'it' : 'they'} started`,
    set_remaining_minutes: `Give ${attempts} ${minutes} from now`,
    set_closing_time: `Close ${attempts} at ${input.closing_time && formatLocalDateTime(input.closing_time)}`,
    remove_limit: `Remove the time limit from ${attempts}`,
    expire_now: `End the time on ${attempts} now`,
  }[input.change];
  return `${sentence}${input.reopen_closed ? `, reopening ${n === 1 ? 'it if it has' : 'any that have'} closed` : ''}`;
}

const SetAttemptScoreInputSchema = z.strictObject({
  ...ASSESSMENT_INPUT,
  assessment_instance_id: IdSchema.describe(
    'ID of the attempt, from the id column of the assessment_instances dataset, filtered by assessment_tid.',
  ),
  score_perc: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe(
      'The new total score as a percentage, from 0 to 100, or more with bonus points. Give this or points.',
    ),
  points: z
    .number()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe('The new total points. Give this or score_perc.'),
});

export const attemptActions = {
  assessment_instances_set_time_limit: assessmentAction({
    description:
      "Change the time limit on attempts students have already started, such as extra time for one student during an exam, as the time limit button on the assessment's Students tab does. It can also reopen closed attempts. To change the limit for students who have not started, edit the assessment's access rules in the course files instead.",
    describe: describeTimeLimit,
    requiredRole: ['Student Data Editor'],
    input: TimeLimitInputSchema,
    authorize: async ({ ctx, input }) => {
      checkTimeLimitInput(input);
      await selectAttempts(ctx, input.assessment_instance_ids);
    },
    run: async ({ ctx, input }) => {
      const change = TIME_LIMIT_CHANGES[input.change];
      const attempts = await selectAttempts(ctx, input.assessment_instance_ids);
      // The update skips closed attempts unless reopening them, and attempts with no limit when
      // adding or subtracting time.
      const reopenable = attempts.filter((attempt) => attempt.open || input.reopen_closed);
      const changing = reopenable.filter(
        (attempt) => change.base_time !== 'date_limit' || attempt.date_limit !== null,
      );
      if (changing.length === 0) {
        const one = attempts.length === 1;
        throw new CourseActionError(
          reopenable.length === 0
            ? `${one ? 'This attempt is' : 'These attempts are'} closed, so the change does nothing. Set reopen_closed to reopen ${one ? 'it' : 'them'}.`
            : `${reopenable.length === 1 ? 'This attempt has' : 'These attempts have'} no time limit to add to or subtract from. Use set_remaining_minutes or set_total_minutes instead.`,
        );
      }
      await updateAssessmentInstancesTimeLimit({
        assessment_id: ctx.assessment.id,
        assessment_instance_ids: changing.map((attempt) => attempt.id),
        base_time: change.base_time,
        time_add: change.sign * (input.minutes ?? 0),
        exact_date:
          input.closing_time === undefined
            ? new Date()
            : // As on the Students tab, a time repeated when clocks go back is read as the later one.
              parseLocalDateTime(
                input.closing_time.length === 16 ? `${input.closing_time}:00` : input.closing_time,
                ctx.course_instance.display_timezone,
              ),
        reopen_closed: input.reopen_closed ?? false,
        authn_user_id: ctx.user.id,
      });
      const reopened = changing.filter((attempt) => !attempt.open).length;
      const unchanged = attempts.length - changing.length;
      return {
        summary: [
          `Changed the time limit on ${count(changing.length, 'attempt')}`,
          reopened > 0 && `, reopening ${reopened} that had closed`,
          unchanged > 0 &&
            `, and left ${count(unchanged, 'attempt')} as ${unchanged === 1 ? 'it was' : 'they were'}`,
          '.',
        ]
          .filter(Boolean)
          .join(''),
      };
    },
  }),
  assessment_instances_set_score: assessmentAction({
    description:
      "Set the total score of one attempt, as editing the total on the attempt's page does, such as to excuse a student. Later grading in the attempt recalculates the total and replaces it. To change one question's score, use instance_questions_set_score.",
    describe: (input) =>
      `Set the total score of attempt ${input.assessment_instance_id} on ${input.assessment_tid} to ${input.score_perc === undefined ? `${input.points} points` : `${input.score_perc}%`}`,
    requiredRole: ['Student Data Editor'],
    input: SetAttemptScoreInputSchema,
    authorize: async ({ ctx, input }) => {
      if ((input.score_perc === undefined) === (input.points === undefined)) {
        throw new CourseActionError('Give either score_perc or points.');
      }
      await selectAttempts(ctx, [input.assessment_instance_id]);
    },
    run: async ({ ctx, input }) => {
      const [attempt] = await selectAttempts(ctx, [input.assessment_instance_id]);
      if (input.score_perc !== undefined) {
        await setAssessmentInstanceScore(attempt.id, input.score_perc, ctx.user.id);
      } else if (input.points !== undefined) {
        await setAssessmentInstancePoints(attempt.id, input.points, ctx.user.id);
      }
      await ltiOutcomes.updateScore(attempt.id);
      const updated = await selectAssessmentInstanceById(attempt.id);
      return {
        summary: `Set the attempt's total score to ${round(updated.score_perc)}% (${round(updated.points)} of ${round(updated.max_points)} points), which was ${round(attempt.score_perc)}%.`,
      };
    },
  }),
  instance_questions_set_score: assessmentAction({
    description:
      "Set the score of one question in one student's attempt, as editing its points on the attempt's page or grading it on the manual grading page does, optionally with feedback for the student. The attempt's total is recalculated and the question leaves the manual grading queue. Setting the manual points replaces any rubric grading of the question.",
    describe: (input) =>
      `Set the score of question ${input.instance_question_id} in ${input.assessment_tid} to ${describeScore(input)}`,
    requiredRole: ['Student Data Editor'],
    input: SetQuestionScoreInputSchema,
    authorize: async ({ ctx, input }) => {
      checkOneScore(input);
      await selectQuestion(ctx, input.instance_question_id);
    },
    run: async ({ ctx, input }) => {
      const question = await selectQuestion(ctx, input.instance_question_id);
      const { grading_job_id } = await updateInstanceQuestionScore({
        assessment: ctx.assessment,
        instance_question_id: question.instance_question.id,
        submission_id: null,
        // Course data has no modification time for the agent to pass back, so this applies the
        // score as the attempt page does when it is not given one.
        check_modified_at: null,
        score: {
          points: input.points,
          score_perc: input.score_perc,
          manual_points: input.manual_points,
          manual_score_perc: input.manual_score_perc,
          auto_points: input.auto_points,
          auto_score_perc: input.auto_score_perc,
          feedback: input.feedback === undefined ? undefined : { manual: input.feedback },
        },
        authn_user_id: ctx.user.id,
      });
      // Feedback is kept with a submission, so without one it would be silently dropped.
      if (input.feedback !== undefined && grading_job_id === null) {
        throw new CourseActionError(
          'This question has no submission to attach feedback to. Set the score without feedback.',
        );
      }
      const { instance_question: updated, assessment_question } = await selectQuestion(
        ctx,
        question.instance_question.id,
      );
      return {
        summary: `Set the question's score to ${round(updated.points)} of ${round(assessment_question.max_points)} points (${round(updated.auto_points)} automatic, ${round(updated.manual_points)} manual), which was ${round(question.instance_question.points)}${input.feedback === undefined ? '' : ', and left feedback'}.`,
      };
    },
  }),
};
