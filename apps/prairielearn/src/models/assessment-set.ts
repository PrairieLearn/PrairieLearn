import { z } from 'zod';

import { executeRow, loadSqlEquiv, queryRow, queryRows, queryScalar } from '@prairielearn/postgres';

import { type AssessmentSet, AssessmentSetSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function selectAssessmentSetById(assessment_set_id: string): Promise<AssessmentSet> {
  return await queryRow(
    sql.select_assessment_set_by_id,
    { assessment_set_id },
    AssessmentSetSchema,
  );
}

export async function selectAssessmentSetsForCourse(course_id: string): Promise<AssessmentSet[]> {
  return await queryRows(sql.select_assessment_sets_for_course, { course_id }, AssessmentSetSchema);
}

export async function isAssessmentSetUsedByOtherAssessments(
  assessment_set_id: string,
  assessment_ids: string[],
) {
  return await queryScalar(
    sql.is_assessment_set_used_by_other_assessments,
    { assessment_set_id, assessment_ids },
    z.boolean(),
  );
}

export async function deleteUnusedAssessmentSet(course_id: string, assessment_set_id: string) {
  await executeRow(sql.delete_unused_assessment_set, { course_id, assessment_set_id });
}
