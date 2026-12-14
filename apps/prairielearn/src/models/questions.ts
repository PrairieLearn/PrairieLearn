import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { type Course, QuestionSchema } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { canConsumePublicQuestions } from '../lib/sharing-validation.js';

import { type QuestionsPageData, QuestionsPageDataSchema } from './questions.types.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const LinkedQuestionSchema = QuestionSchema.pick({ id: true, grading_method: true }).extend({
  linked_course_id: IdSchema,
  qid: z.string(),
  source_course_name: z.string(),
  has_workspace: z.boolean(),
});

/** Saved references whose source question is still publicly available to link. */
export async function selectLinkedQuestionsForCourse(
  course_id: string | number,
  questionIds?: string[],
) {
  const links = await sqldb.queryRows(
    sql.select_linked_questions_for_course,
    { course_id, question_ids: questionIds ?? null },
    LinkedQuestionSchema,
  );
  const [sharingCourses, disabledWorkspaceCourses] = await Promise.all([
    features.enabledCourseIds('question-sharing', [
      ...new Set(links.map((link) => link.linked_course_id)),
    ]),
    features.enabledCourseIds('disable-public-workspaces', [
      ...new Set(links.filter((link) => link.has_workspace).map((link) => link.linked_course_id)),
    ]),
  ]);
  return links.filter(
    (link) =>
      sharingCourses.has(link.linked_course_id) &&
      !(link.has_workspace && disabledWorkspaceCourses.has(link.linked_course_id)),
  );
}

/**
 * Whether the course has at least one question available to add to an
 * assessment (i.e. not deleted and not a draft). Matches the criteria used by
 * the assessment question picker.
 */
export async function selectCourseHasQuestions(
  course: Pick<Course, 'id' | 'institution_id'>,
): Promise<boolean> {
  const hasLocal = await sqldb.queryScalar(
    sql.select_course_has_questions,
    { course_id: course.id },
    z.boolean(),
  );
  if (hasLocal) return true;
  return (
    (await canConsumePublicQuestions(course)) &&
    (await selectLinkedQuestionsForCourse(course.id)).length > 0
  );
}

export async function selectQuestionsForCourse(
  course_id: string | number,
  course_instance_ids: string[],
  includeLinked = false,
): Promise<QuestionsPageData[]> {
  const links = includeLinked ? await selectLinkedQuestionsForCourse(course_id) : [];
  return await sqldb.queryRows(
    sql.select_questions_for_course,
    {
      course_id,
      course_instance_ids,
      links: JSON.stringify(links),
    },
    QuestionsPageDataSchema,
  );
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
