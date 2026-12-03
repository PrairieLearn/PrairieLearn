import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows } from '@prairielearn/postgres';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Start a new session or week for the user if the current one has ended, and lock the row until
 * the transaction ends so concurrent reports from the same user see the same windows.
 */
export async function advanceCourseAgentUsageWindows({
  user_id,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  session_seconds: number;
  week_seconds: number;
}) {
  await execute(sql.advance_windows, { user_id, session_seconds, week_seconds });
}

const CourseAgentUsageWindowCostSchema = z.object({
  window: z.enum(['session', 'week']),
  /** Null when the window has ended, so the next request starts a new one. */
  resets_at: z.date().nullable(),
  cost: z.number(),
});

/** The user's windows and their spending in each; none if the user has never used the agent. */
export async function selectCourseAgentUsageWindowCosts({
  user_id,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  session_seconds: number;
  week_seconds: number;
}) {
  return await queryRows(
    sql.select_window_costs,
    { user_id, session_seconds, week_seconds },
    CourseAgentUsageWindowCostSchema,
  );
}
