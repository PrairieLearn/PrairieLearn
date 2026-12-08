import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { features } from '../lib/features/index.js';
import { idsEqual } from '../lib/id.js';

import { type QuestionsPageData, QuestionsPageDataSchema } from './questions.types.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

/**
 * Whether the course has at least one question available to add to an
 * assessment (i.e. not deleted and not a draft). Matches the criteria used by
 * the assessment question picker.
 */
export async function selectCourseHasQuestions(course_id: string | number): Promise<boolean> {
  return await sqldb.queryScalar(sql.select_course_has_questions, { course_id }, z.boolean());
}

export async function selectQuestionsForCourse(
  course_id: string | number,
  course_instance_ids: string[],
  includeLinked = false,
): Promise<QuestionsPageData[]> {
  const sourceIds = includeLinked
    ? await sqldb.queryScalars(sql.select_linked_source_courses, { course_id }, IdSchema)
    : [];
  const [sharingCourses, disabledWorkspaceCourses] = await Promise.all([
    features.enabledCourseIds('question-sharing', sourceIds),
    features.enabledCourseIds('disable-public-workspaces', sourceIds),
  ]);
  const rows = await sqldb.queryRows(
    sql.select_questions_for_course,
    {
      course_id,
      linked_course_ids: [...sharingCourses],
      disabled_workspace_courses: [...disabledWorkspaceCourses],
    },
    QuestionsPageDataSchema,
  );

  const questions = rows.map((row) => ({
    ...row,
    assessments: (row.assessments ?? []).filter((a) =>
      course_instance_ids.some((id) => idsEqual(id, a.assessment.course_instance_id)),
    ),
  }));
  return questions;
}

export async function selectPublicQuestionsForCourse(
  course_id: string | number,
): Promise<QuestionsPageData[]> {
  const rows = await sqldb.queryRows(
    sql.select_public_questions_for_course,
    { course_id },
    QuestionsPageDataSchema,
  );

  return rows;
}
