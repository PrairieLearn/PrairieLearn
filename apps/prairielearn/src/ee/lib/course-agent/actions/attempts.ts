import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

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

const SetQuestionScoreInputSchema = z.strictObject({
  ...ASSESSMENT_INPUT,
  instance_question_id: IdSchema.describe(
    'ID of the question in the attempt, from the id column of the instance_questions dataset, filtered by assessment_tid.',
  ),
  points: z
    .number()
    .min(-100_000)
    .max(100_000)
    .describe(
      'The new total points for the question. Automatic points stay as they are and manual points make up the difference.',
    ),
  feedback: z
    .string()
    .max(10_000)
    .optional()
    .describe(
      "Feedback for the student, in Markdown, shown with the student's last submission as on the manual grading page. It replaces earlier manual grading feedback.",
    ),
});

export const attemptActions = {
  instance_questions_set_score: assessmentAction({
    description:
      "Set the score of one question in one student's attempt, as editing its points on the attempt's page or grading it on the manual grading page does, optionally with feedback for the student. The attempt's total is recalculated and the question leaves the manual grading queue. Manual points make up the new total, which replaces any rubric grading of the question.",
    requiredRole: ['Student Data Editor'],
    input: SetQuestionScoreInputSchema,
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
