import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryOptionalRow, queryRow, queryScalars } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import * as ltiOutcomes from '../../../../lib/ltiOutcomes.js';
import { updateInstanceQuestionScore } from '../../../../lib/manualGrading.js';

import { ASSESSMENT_INPUT, assessmentAction, count, listSome } from './action.js';

const sql = loadSqlEquiv(import.meta.url);

const InstanceQuestionTargetSchema = z.object({
  instance_question_id: IdSchema,
  assessment_question_id: IdSchema,
  manual_rubric_id: IdSchema.nullable(),
  max_points: z.number().nullable(),
  max_auto_points: z.number().nullable(),
  max_manual_points: z.number().nullable(),
  qid: z.string().nullable(),
  submission_id: IdSchema.nullable(),
  has_any_submission: z.boolean(),
});

const GradedPointsSchema = z.object({
  points: z.number().nullable(),
  manual_points: z.number().nullable(),
  auto_points: z.number().nullable(),
});

const GradeInstanceQuestionInputSchema = z
  .strictObject({
    ...ASSESSMENT_INPUT,
    instance_question_id: IdSchema.describe(
      'ID of the student question attempt to grade, from id in instance_questions.',
    ),
    submission_id: IdSchema.optional().describe(
      'ID of a specific submission on instance_question_id to grade. Omit to grade the latest submission.',
    ),
    rubric_item_ids: z
      .array(IdSchema)
      .max(100)
      .optional()
      .describe(
        'IDs of the selected rubric items when the assessment question has a rubric. Pass [] when no items apply. Omit when the question has no rubric.',
      ),
    adjust_points: z
      .number()
      .optional()
      .describe(
        'Optional point adjustment added to or subtracted from the rubric total. Only valid with rubric_item_ids.',
      ),
    manual_points: z
      .number()
      .optional()
      .describe(
        'Manual points to award when the assessment question does not use a rubric. Omit when grading with rubric_item_ids.',
      ),
    auto_points: z
      .number()
      .optional()
      .describe(
        'Override automatic grading points. Omit to preserve the existing automatic points.',
      ),
    submission_note: z
      .string()
      .max(50_000)
      .nullable()
      .optional()
      .describe(
        'Markdown feedback comment shown to the student on the submission. Pass null or "" to clear; omit to keep any existing note.',
      ),
  })
  .check((ctx) => {
    const { rubric_item_ids, adjust_points, manual_points, auto_points } = ctx.value;
    if (manual_points !== undefined && rubric_item_ids !== undefined) {
      ctx.issues.push({
        code: 'custom',
        input: manual_points,
        path: ['manual_points'],
        message: 'Pass either rubric_item_ids or manual_points, not both.',
      });
    }
    if (adjust_points !== undefined && rubric_item_ids === undefined) {
      ctx.issues.push({
        code: 'custom',
        input: adjust_points,
        path: ['adjust_points'],
        message: 'adjust_points requires rubric_item_ids.',
      });
    }
    if (rubric_item_ids === undefined && manual_points === undefined && auto_points === undefined) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['manual_points'],
        message:
          'Provide rubric_item_ids (when the question has a rubric), manual_points, or auto_points.',
      });
    }
  });

type GradeInstanceQuestionInput = z.infer<typeof GradeInstanceQuestionInputSchema>;

function formatNumber(n: number) {
  return Number.isInteger(n) ? String(n) : Number(n.toFixed(4)).toString();
}

function describeGrade(input: GradeInstanceQuestionInput) {
  const details: string[] = [];
  if (input.rubric_item_ids !== undefined) {
    const uniqueCount = new Set(input.rubric_item_ids).size;
    details.push(count(uniqueCount, 'rubric item'));
    if (input.adjust_points) {
      details.push(
        `${input.adjust_points > 0 ? '+' : ''}${formatNumber(input.adjust_points)} adjustment`,
      );
    }
  } else if (input.manual_points !== undefined) {
    details.push(`${formatNumber(input.manual_points)} manual pts`);
  }
  if (input.auto_points !== undefined) {
    details.push(`${formatNumber(input.auto_points)} auto pts`);
  }
  if (input.submission_note !== undefined) {
    details.push(input.submission_note ? 'feedback note' : 'clear feedback note');
  }
  return `Grade instance question ${input.instance_question_id} on ${input.assessment_tid} in ${input.course_instance_short_name}${details.length > 0 ? ` (${details.join(', ')})` : ''}`;
}

export const manualGradingActions = {
  grade_instance_question: assessmentAction({
    title: 'Manually grade a submission',
    description:
      'Record a manual grade on a student submission, matching the manual grading panel: select rubric items (plus an optional point adjustment) when the question has a rubric, or set manual_points when it does not, with an optional auto_points override and Markdown submission_note.',
    annotations: { destructiveHint: true, idempotentHint: true },
    describe: describeGrade,
    courseInstanceRole: 'Student Data Editor',
    input: GradeInstanceQuestionInputSchema,
    run: async ({ ctx, input }) => {
      const target = await queryOptionalRow(
        sql.select_instance_question_for_manual_grading,
        {
          assessment_id: ctx.assessment.id,
          instance_question_id: input.instance_question_id,
          submission_id: input.submission_id ?? null,
        },
        InstanceQuestionTargetSchema,
      );
      if (!target) {
        throw new HttpStatusError(
          404,
          `The assessment "${ctx.assessment.tid}" has no instance question with ID ${input.instance_question_id}. Find instance question IDs in the instance_questions dataset, filtered by assessment_tid.`,
        );
      }
      if (!target.has_any_submission) {
        throw new HttpStatusError(
          400,
          `Instance question ${input.instance_question_id} has no student submission to grade.`,
        );
      }
      if (target.submission_id === null) {
        throw new HttpStatusError(
          404,
          `Instance question ${input.instance_question_id} has no submission with ID ${input.submission_id}.`,
        );
      }

      if (target.manual_rubric_id !== null) {
        if (input.manual_points !== undefined) {
          throw new HttpStatusError(
            400,
            'This question uses a manual grading rubric. Pass rubric_item_ids (and optional adjust_points) instead of manual_points.',
          );
        }
        if (input.rubric_item_ids === undefined && input.auto_points === undefined) {
          throw new HttpStatusError(
            400,
            'This question uses a manual grading rubric. Pass rubric_item_ids to grade it.',
          );
        }
      } else {
        if (input.rubric_item_ids !== undefined) {
          throw new HttpStatusError(
            400,
            'This question has no manual grading rubric. Pass manual_points instead of rubric_item_ids.',
          );
        }
      }

      let manualRubricData:
        | {
            rubric_id: string;
            applied_rubric_items: { rubric_item_id: string }[];
            adjust_points: number;
          }
        | undefined;
      if (target.manual_rubric_id !== null && input.rubric_item_ids !== undefined) {
        const uniqueIds = [...new Set(input.rubric_item_ids)];
        if (uniqueIds.length > 0) {
          const activeIds = new Set(
            await queryScalars(
              sql.select_active_rubric_item_ids,
              { rubric_id: target.manual_rubric_id },
              IdSchema,
            ),
          );
          const unknownIds = uniqueIds.filter((id) => !activeIds.has(id));
          if (unknownIds.length > 0) {
            throw new HttpStatusError(
              400,
              `Unknown rubric item ID ${listSome(unknownIds)} for this question's rubric. Look up active item IDs in the rubric_items dataset.`,
            );
          }
        }
        manualRubricData = {
          rubric_id: target.manual_rubric_id,
          applied_rubric_items: uniqueIds.map((rubric_item_id) => ({ rubric_item_id })),
          adjust_points: input.adjust_points ?? 0,
        };
      }

      const { lti_assessment_instance_id } = await updateInstanceQuestionScore({
        assessment: ctx.assessment,
        instance_question_id: target.instance_question_id,
        submission_id: target.submission_id,
        check_modified_at: null,
        score: {
          manual_points: input.manual_points ?? null,
          auto_points: input.auto_points ?? null,
          feedback:
            input.submission_note !== undefined ? { manual: input.submission_note ?? '' } : null,
          manual_rubric_data: manualRubricData,
        },
        authn_user_id: ctx.user.id,
        is_ai_graded: false,
        skip_lti_outcomes: true,
      });

      const graded = await queryRow(
        sql.select_graded_instance_question_points,
        { instance_question_id: target.instance_question_id },
        GradedPointsSchema,
      );
      const qLabel = target.qid ? ` (${target.qid})` : '';
      const totalStr = `${formatNumber(graded.points ?? 0)} / ${formatNumber(target.max_points ?? 0)} points`;
      const partsStr = `${formatNumber(graded.manual_points ?? 0)} manual, ${formatNumber(graded.auto_points ?? 0)} auto`;

      return {
        summary: `Graded instance question ${target.instance_question_id}${qLabel} on ${ctx.assessment.tid}: ${totalStr} (${partsStr}).`,
        afterCommit: lti_assessment_instance_id
          ? async () => {
              await ltiOutcomes.updateScore(lti_assessment_instance_id);
            }
          : undefined,
      };
    },
  }),
};
