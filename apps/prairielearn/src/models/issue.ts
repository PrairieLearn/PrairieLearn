import { z } from 'zod';

import { loadSqlEquiv, queryOptionalScalar, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { IssueSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** The course's own issues among `issue_ids`, in ID order. Issues caused by PrairieLearn are left out. */
export async function selectIssuesByIdsInCourse({
  course_id,
  issue_ids,
}: {
  course_id: string;
  issue_ids: string[];
}) {
  return await queryRows(
    sql.select_issues_by_ids_in_course,
    { course_id, issue_ids },
    IssueSchema.pick({ id: true, open: true }),
  );
}

/**
 * Opens or closes one of the course's own issues, and audit logs the change. Returns false when
 * the course has no such issue.
 */
export async function updateIssueOpen({
  issue_id,
  open,
  course_id,
  authn_user_id,
}: {
  issue_id: string;
  open: boolean;
  course_id: string;
  authn_user_id: string;
}): Promise<boolean> {
  const updated_issue_id = await queryOptionalScalar(
    sql.update_issue_open,
    { issue_id, new_open: open, course_id, authn_user_id },
    IdSchema,
  );
  return updated_issue_id !== null;
}

/**
 * Opens or closes the course's own issues among `issue_ids` that are not already so, audit logging
 * each, and returns how many changed.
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
}): Promise<number> {
  return await queryScalar(
    sql.update_issues_open,
    { issue_ids, open, course_id, authn_user_id },
    z.number(),
  );
}
