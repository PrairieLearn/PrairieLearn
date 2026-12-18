import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows } from '@prairielearn/postgres';

import type { Assessment, AssessmentQuestion } from '../../../lib/db-types.js';
import type { RubricTemplateKeys } from '../../../lib/manualGrading.types.js';

import { InstanceQuestionRowSchema } from './assessmentQuestion.types.js';

const sql = loadSqlEquiv(import.meta.url);

const RubricTemplateKeyRowsSchema = z.object({
  params_keys: z.string().array().nullable(),
  true_answer_keys: z.string().array().nullable(),
  submitted_answer_keys: z.string().array().nullable(),
});

export async function selectInstanceQuestionsForManualGrading({
  assessment,
  assessment_question,
  includeDraftStatus = false,
}: {
  assessment: Assessment;
  assessment_question: AssessmentQuestion;
  includeDraftStatus?: boolean;
}) {
  return await queryRows(
    sql.select_instance_questions_manual_grading,
    {
      assessment_id: assessment.id,
      assessment_question_id: assessment_question.id,
      course_instance_id: assessment.course_instance_id,
      include_draft_status: includeDraftStatus,
    },
    InstanceQuestionRowSchema,
  );
}

export async function selectRubricTemplateKeys({
  assessment_question,
}: {
  assessment_question: AssessmentQuestion;
}): Promise<RubricTemplateKeys> {
  const variants = await queryRows(
    sql.select_rubric_template_keys,
    { assessment_question_id: assessment_question.id },
    RubricTemplateKeyRowsSchema,
  );

  // Aggregate the keys across all sampled variants.
  return {
    params: [...new Set(variants.flatMap((variant) => variant.params_keys ?? []))],
    correct_answers: [...new Set(variants.flatMap((variant) => variant.true_answer_keys ?? []))],
    submitted_answers: [
      ...new Set(variants.flatMap((variant) => variant.submitted_answer_keys ?? [])),
    ],
  };
}

export async function updateInstanceQuestions({
  assessment_question,
  instance_question_ids,
  update_requires_manual_grading,
  requires_manual_grading,
  update_assigned_grader,
  assigned_grader,
}: {
  assessment_question: AssessmentQuestion;
  instance_question_ids: string[];
  update_requires_manual_grading: boolean;
  requires_manual_grading: boolean | null;
  update_assigned_grader: boolean;
  assigned_grader: string | null;
}) {
  await execute(sql.update_instance_questions, {
    assessment_question_id: assessment_question.id,
    instance_question_ids,
    update_requires_manual_grading,
    requires_manual_grading,
    update_assigned_grader,
    assigned_grader,
  });
}
