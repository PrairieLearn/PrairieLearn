import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import * as ltiOutcomes from '../../../../lib/ltiOutcomes.js';
import { updateInstanceQuestionScore } from '../../../../lib/manualGrading.js';
import { selectInstanceQuestionsByIdsForAssessment } from '../../../../models/instance-question.js';

import {
  ASSESSMENT_INPUT,
  type AssessmentActionContext,
  CourseActionError,
  assessmentAction,
} from './action.js';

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

export const attemptActions = {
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
        // The LMS is sent the attempt's score only once the new score is committed.
        afterCommit: async () => {
          await ltiOutcomes.updateScore(question.instance_question.assessment_instance_id);
        },
      };
    },
  }),
};
