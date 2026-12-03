import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Lock the user's windows until the transaction ends, so concurrent reports from the same user
 * see the same windows, and start a new session or week if the current one has ended. Returns
 * the time the windows were judged at, read after the lock, for dating the report.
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
  const now = await queryScalar(sql.lock_windows, { user_id }, z.date());
  await execute(sql.advance_windows, { user_id, now, session_seconds, week_seconds });
  return now;
}

const CourseAgentUsageWindowCostSchema = z.object({
  name: z.enum(['session', 'week']),
  /** Null when the window has ended, so the next request starts a new one. */
  resets_at: z.date().nullable(),
  cost: z.number(),
});

/**
 * The user's windows and their spending in each, as of `now` or else the current time; none if
 * the user has never used the agent.
 */
export async function selectCourseAgentUsageWindowCosts({
  user_id,
  now,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  now: Date | null;
  session_seconds: number;
  week_seconds: number;
}) {
  return await queryRows(
    sql.select_window_costs,
    { user_id, now, session_seconds, week_seconds },
    CourseAgentUsageWindowCostSchema,
  );
}
