import { loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

import { CourseAgentReviewSchema } from '../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** A decision PrairieLearn recorded before the agent service recorded its own. */
export async function selectOptionalCourseAgentReview({
  course_agent_conversation_id,
  agent_review_id,
}: {
  course_agent_conversation_id: string;
  agent_review_id: string;
}) {
  return await queryOptionalRow(
    sql.select_course_agent_review,
    { course_agent_conversation_id, agent_review_id },
    CourseAgentReviewSchema,
  );
}
