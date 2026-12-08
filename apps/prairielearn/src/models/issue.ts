import { z } from 'zod';

import { loadSqlEquiv, queryRow, queryScalars } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

const sql = loadSqlEquiv(import.meta.url);

/** The course's own issue IDs among `issue_ids`, in ID order. Issues caused by PrairieLearn are left out. */
export async function selectIssuesByIdsInCourse({
  course_id,
  issue_ids,
}: {
  course_id: string;
  issue_ids: string[];
}) {
  return await queryScalars(sql.select_issues_by_ids_in_course, { course_id, issue_ids }, IdSchema);
}

/**
 * Opens or closes the course's own issues among `issue_ids` that are not already so, audit logging
 * each change, and returns how many existed in the course and how many changed.
 */
export async function updateIssuesOpen({
  issue_ids,
  open,
  course_id,
  authn_user_id,
}: {
  issue_ids: string[];
  open: boolean;
  course_id: string;
  authn_user_id: string;
}): Promise<{ matchedCount: number; updatedCount: number }> {
  const { matched_count, updated_count } = await queryRow(
    sql.update_issues_open,
    { issue_ids, open, course_id, authn_user_id },
    z.object({ matched_count: z.number(), updated_count: z.number() }),
  );
  return { matchedCount: matched_count, updatedCount: updated_count };
}
