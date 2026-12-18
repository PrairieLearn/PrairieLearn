import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow, queryRows } from '@prairielearn/postgres';
import { DateFromISOString, IdSchema } from '@prairielearn/zod';

import { RubricGradingItemSchema, RubricItemSchema } from '../lib/db-types.js';
import { safeMustacheRender } from '../lib/mustache.js';
import { SubmissionAnnotationKindSchema } from '../lib/submission-files.js';

const sql = loadSqlEquiv(import.meta.url);

const PublishedManualGradeSchema = z.object({
  points: z.number(),
  manualPoints: z.number(),
  autoPoints: z.number(),
  maxPoints: z.number(),
  maxManualPoints: z.number(),
  maxAutoPoints: z.number(),
  feedback: z.string(),
  rubric: z
    .object({
      id: IdSchema,
      startingPoints: z.number(),
      minPoints: z.number(),
      maxExtraPoints: z.number(),
      adjustmentPoints: z.number(),
      computedPoints: z.number(),
      replaceAutoPoints: z.boolean(),
      items: z.array(
        RubricItemSchema.pick({ id: true, points: true, description: true }).extend({
          score: RubricGradingItemSchema.shape.score,
          applied: z.boolean(),
          alwaysShowToStudents: RubricItemSchema.shape.always_show_to_students,
          showToStudents: RubricItemSchema.shape.show_to_students,
          explanation: z.string(),
        }),
      ),
    })
    .nullable(),
});
export type PublishedManualGrade = z.infer<typeof PublishedManualGradeSchema>;

/** Record the resolved grade inside the transaction that published it. */
export async function insertManualGradingPublication({ gradingJobId }: { gradingJobId: string }) {
  const { template_data, ...grade } = await queryRow(
    sql.select_publication_data,
    { grading_job_id: gradingJobId },
    PublishedManualGradeSchema.extend({
      template_data: z.record(z.string(), z.unknown()).nullable(),
    }),
  );

  // Freeze submission-specific wording as Markdown so history can use the
  // same HTML sanitization as current feedback without re-evaluating templates.
  if (grade.rubric && template_data) {
    for (const item of grade.rubric.items) {
      item.description = safeMustacheRender(item.description, template_data).rendered;
      item.explanation = safeMustacheRender(item.explanation, template_data).rendered;
    }
  }

  await execute(sql.insert_publication, {
    grading_job_id: gradingJobId,
    grade: JSON.stringify(grade),
  });
}

const PublicationSchema = z.object({
  gradingJobId: IdSchema,
  gradedAt: DateFromISOString,
  graderName: z.string(),
  grade: PublishedManualGradeSchema.nullable(),
  legacy: z
    .object({
      manualPoints: z.number().nullable(),
      autoPoints: z.number().nullable(),
      feedback: z.string().nullable(),
      score: z.number().nullable(),
    })
    .nullable(),
  files: z.array(
    z.object({ id: IdSchema, fileName: z.string(), kind: SubmissionAnnotationKindSchema }),
  ),
});
export type ManualGradePublication = z.infer<typeof PublicationSchema>;

const SubmissionHistorySchema = z.object({
  submissionId: IdSchema,
  variantId: IdSchema,
  submittedAt: DateFromISOString,
  fileNames: z.array(z.string()),
  publications: z.array(PublicationSchema),
});

/** Staff-only history for an authorized instance question, including ungraded attempts. */
export async function listManualGradingHistory({
  instanceQuestionId,
}: {
  instanceQuestionId: string;
}) {
  return await queryRows(
    sql.list_history,
    {
      instance_question_id: instanceQuestionId,
      supported_kinds: SubmissionAnnotationKindSchema.exclude(['code', 'html']).options,
    },
    SubmissionHistorySchema,
  );
}
