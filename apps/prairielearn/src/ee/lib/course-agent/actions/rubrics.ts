import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { loadSqlEquiv, queryOptionalRow, queryRows, queryScalars } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import * as ltiOutcomes from '../../../../lib/ltiOutcomes.js';
import { updateAssessmentQuestionRubric } from '../../../../lib/manualGrading.js';

import {
  ASSESSMENT_INPUT,
  type AssessmentActionContext,
  assessmentAction,
  count,
  listSome,
} from './action.js';

const sql = loadSqlEquiv(import.meta.url);

const AssessmentQuestionRowSchema = z.object({
  id: IdSchema,
  manual_rubric_id: IdSchema.nullable(),
  max_points: z.number().nullable(),
  max_manual_points: z.number().nullable(),
  qid: z.string().nullable(),
});

const ASSESSMENT_QUESTION_TARGET_INPUT = {
  ...ASSESSMENT_INPUT,
  qid: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      'Directory path of the question under questions/, from qid in assessment_questions. Give either this or assessment_question_id.',
    ),
  assessment_question_id: IdSchema.optional().describe(
    'ID of the assessment question, from id in assessment_questions. Give either this or qid.',
  ),
};

function normalizeQid(raw: string) {
  const stripped = raw.trim().replace(/^\/+|\/+$/g, '');
  if (stripped === 'questions') return '';
  return stripped.startsWith('questions/') ? stripped.slice('questions/'.length) : stripped;
}

function checkTarget(ctx: {
  value: { qid?: string; assessment_question_id?: string };
  issues: z.core.$ZodRawIssue[];
}) {
  if ((ctx.value.qid !== undefined) === (ctx.value.assessment_question_id !== undefined)) {
    ctx.issues.push({
      code: 'custom',
      input: ctx.value,
      path: ['qid'],
      message: 'Give either qid or assessment_question_id, not both.',
    });
  }
}

function describeQuestionTarget(input: { qid?: string; assessment_question_id?: string }) {
  return input.qid
    ? normalizeQid(input.qid) || input.qid
    : `question #${input.assessment_question_id}`;
}

async function locateAssessmentQuestion(
  ctx: AssessmentActionContext,
  input: { qid?: string; assessment_question_id?: string },
) {
  if (input.assessment_question_id !== undefined) {
    const row = await queryOptionalRow(
      sql.select_assessment_question_by_id_for_assessment,
      {
        assessment_id: ctx.assessment.id,
        assessment_question_id: input.assessment_question_id,
      },
      AssessmentQuestionRowSchema,
    );
    if (!row) {
      throw new HttpStatusError(
        404,
        `The assessment "${ctx.assessment.tid}" has no assessment question with ID ${input.assessment_question_id}. Find assessment question IDs in the assessment_questions dataset.`,
      );
    }
    return row;
  }

  const qid = normalizeQid(input.qid ?? '');
  if (!qid) {
    throw new HttpStatusError(400, 'Provide a question directory path under questions/.');
  }
  const rows = await queryRows(
    sql.select_assessment_questions_by_qid_for_assessment,
    { assessment_id: ctx.assessment.id, qid },
    AssessmentQuestionRowSchema,
  );
  if (rows.length === 0) {
    throw new HttpStatusError(
      404,
      `The assessment "${ctx.assessment.tid}" has no question "${qid}". Find assessment questions in the assessment_questions dataset.`,
    );
  }
  if (rows.length > 1) {
    throw new HttpStatusError(
      400,
      `Multiple questions on "${ctx.assessment.tid}" match "${qid}". Pass assessment_question_id instead.`,
    );
  }
  return rows[0];
}

const RubricItemInputSchema = z.strictObject({
  id: IdSchema.optional().describe(
    'Existing rubric item ID from rubric_items, to update it in place and recompute submissions graded with it. Omit for a new item.',
  ),
  points: z.number().describe('Points added (positive) or subtracted (negative) when selected.'),
  description: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Short label shown to graders and students (at most 100 characters).'),
  explanation: z
    .string()
    .max(10_000)
    .nullable()
    .optional()
    .describe('Explanation shown to students when the item is visible.'),
  grader_note: z
    .string()
    .max(10_000)
    .nullable()
    .optional()
    .describe('Private guidance for human graders and AI grading.'),
  always_show_to_students: z
    .boolean()
    .optional()
    .describe('Whether students always see the item (default true), or only when selected.'),
});

const SetRubricInputSchema = z
  .strictObject({
    ...ASSESSMENT_QUESTION_TARGET_INPUT,
    starting_points: z
      .number()
      .describe(
        'Points before rubric items are applied, such as 0 for positive grading or max_manual_points for negative grading.',
      ),
    min_points: z
      .number()
      .describe('Minimum points computed from rubric items before any adjustment.'),
    max_extra_points: z
      .number()
      .describe('Maximum extra points allowed above the question maximum before any adjustment.'),
    replace_auto_points: z
      .boolean()
      .optional()
      .describe(
        'Whether the rubric computes total question points instead of only manual points (default false).',
      ),
    grader_guidelines: z
      .string()
      .max(10_000)
      .nullable()
      .optional()
      .describe('General instructions for graders applying the rubric.'),
    tag_for_manual_grading: z
      .boolean()
      .optional()
      .describe(
        'Whether to mark all existing submissions on this question as requiring manual grading again (default false).',
      ),
    rubric_items: z
      .array(RubricItemInputSchema)
      .min(1)
      .max(100)
      .describe('Ordered list of rubric items.'),
  })
  .check((ctx) => {
    checkTarget(ctx);
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const item of ctx.value.rubric_items) {
      if (!item.id) continue;
      if (seen.has(item.id)) duplicates.push(item.id);
      seen.add(item.id);
    }
    if (duplicates.length > 0) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value.rubric_items,
        path: ['rubric_items'],
        message: `Duplicate rubric item IDs: ${listSome([...new Set(duplicates)])}.`,
      });
    }
  });

const DeleteRubricInputSchema = z
  .strictObject({
    ...ASSESSMENT_QUESTION_TARGET_INPUT,
  })
  .check(checkTarget);

export const rubricActions = {
  set_assessment_question_rubric: assessmentAction({
    title: 'Set assessment question rubric',
    description:
      'Create or replace the manual grading rubric on an assessment question. Include existing rubric_items IDs when editing items in place so submissions already graded with those items recompute cleanly.',
    annotations: { destructiveHint: true, idempotentHint: true },
    describe: (input) =>
      `Set rubric with ${count(input.rubric_items.length, 'item')} on ${describeQuestionTarget(input)} on ${input.assessment_tid} in ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    input: SetRubricInputSchema,
    run: async ({ ctx, input }) => {
      const aq = await locateAssessmentQuestion(ctx, input);
      const replaceAutoPoints = input.replace_auto_points ?? false;
      const baseMaxPoints = replaceAutoPoints ? (aq.max_points ?? 0) : (aq.max_manual_points ?? 0);
      const maxRubricPoints = baseMaxPoints + input.max_extra_points;
      if (maxRubricPoints <= input.min_points) {
        throw new HttpStatusError(
          400,
          `Rubric maximum (${maxRubricPoints}) must exceed min_points (${input.min_points}). This question has max_manual_points=${aq.max_manual_points ?? 0} and max_points=${aq.max_points ?? 0}${!replaceAutoPoints && (aq.max_manual_points ?? 0) === 0 && (aq.max_points ?? 0) > 0 ? '; set replace_auto_points to true to grade total points with a rubric' : ''}.`,
        );
      }

      const providedIds = input.rubric_items
        .map((item) => item.id)
        .filter((id): id is string => id !== undefined);
      if (providedIds.length > 0) {
        const existingIds = aq.manual_rubric_id
          ? new Set(
              await queryScalars(
                sql.select_rubric_item_ids_by_rubric_id,
                { rubric_id: aq.manual_rubric_id },
                IdSchema,
              ),
            )
          : new Set<string>();
        const unknownIds = providedIds.filter((id) => !existingIds.has(id));
        if (unknownIds.length > 0) {
          throw new HttpStatusError(
            400,
            `Unknown rubric item ID ${listSome(unknownIds)} for this question. Omit id for new items, or look up existing IDs in rubric_items.`,
          );
        }
      }

      const actionVerb = aq.manual_rubric_id ? 'Updated' : 'Created';
      const { lti_assessment_instance_ids } = await updateAssessmentQuestionRubric({
        assessment: ctx.assessment,
        assessment_question_id: aq.id,
        use_rubric: true,
        replace_auto_points: replaceAutoPoints,
        starting_points: input.starting_points,
        min_points: input.min_points,
        max_extra_points: input.max_extra_points,
        grader_guidelines: input.grader_guidelines ?? null,
        tag_for_manual_grading: input.tag_for_manual_grading ?? false,
        rubric_items: input.rubric_items.map((item, order) => ({
          id: item.id,
          order,
          points: item.points,
          description: item.description,
          explanation: item.explanation === null ? '' : (item.explanation ?? null),
          grader_note: item.grader_note === null ? '' : (item.grader_note ?? null),
          always_show_to_students: item.always_show_to_students ?? true,
        })),
        authn_user_id: ctx.user.id,
        skip_lti_outcomes: true,
      });

      const label = aq.qid ?? `#${aq.id}`;
      return {
        summary: `${actionVerb} rubric with ${count(input.rubric_items.length, 'item')} on ${label} on ${ctx.assessment.tid}${lti_assessment_instance_ids.length > 0 ? ` (recomputed ${count(lti_assessment_instance_ids.length, 'graded assessment instance')})` : ''}.`,
        afterCommit:
          lti_assessment_instance_ids.length > 0
            ? async () => {
                for (const id of lti_assessment_instance_ids) {
                  await ltiOutcomes.updateScore(id);
                }
              }
            : undefined,
      };
    },
  }),
  delete_assessment_question_rubric: assessmentAction({
    title: 'Delete assessment question rubric',
    description: 'Remove the manual grading rubric from an assessment question.',
    annotations: { destructiveHint: true, idempotentHint: false },
    describe: (input) =>
      `Remove rubric from ${describeQuestionTarget(input)} on ${input.assessment_tid} in ${input.course_instance_short_name}`,
    courseInstanceRole: 'Student Data Editor',
    input: DeleteRubricInputSchema,
    run: async ({ ctx, input }) => {
      const aq = await locateAssessmentQuestion(ctx, input);
      if (!aq.manual_rubric_id) {
        throw new HttpStatusError(
          400,
          `The question ${aq.qid ? `"${aq.qid}"` : `#${aq.id}`} on "${ctx.assessment.tid}" has no rubric to remove.`,
        );
      }
      await updateAssessmentQuestionRubric({
        assessment: ctx.assessment,
        assessment_question_id: aq.id,
        use_rubric: false,
        replace_auto_points: false,
        starting_points: 0,
        min_points: 0,
        max_extra_points: 0,
        grader_guidelines: null,
        tag_for_manual_grading: false,
        rubric_items: [],
        authn_user_id: ctx.user.id,
        skip_lti_outcomes: true,
      });
      const label = aq.qid ?? `#${aq.id}`;
      return {
        summary: `Removed rubric from ${label} on ${ctx.assessment.tid}.`,
      };
    },
  }),
};
