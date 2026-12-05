import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Lock the user's windows until the transaction ends, so concurrent reports from the same user
 * see the same windows. Returns the time read after the lock, for dating the report and judging
 * the windows.
 */
export async function lockCourseAgentUsageWindows(user_id: string) {
  return await queryScalar(sql.lock_windows, { user_id }, z.date());
}

/** Start a new session or week for the user if the current one ended by `now`. */
export async function advanceCourseAgentUsageWindows({
  user_id,
  now,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  now: Date;
  session_seconds: number;
  week_seconds: number;
}) {
  await execute(sql.advance_windows, { user_id, now, session_seconds, week_seconds });
}

const CourseAgentUsageWindowCostSchema = z.object({
  name: z.enum(['session', 'week']),
  /** Null when the window has ended, so the next request starts a new one. */
  resets_at: z.date().nullable(),
  cost: z.number(),
});

/** The user's windows and their spending in each as of `now`; none if the user never used the agent. */
export async function selectCourseAgentUsageWindowCosts({
  user_id,
  now,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  now: Date;
  session_seconds: number;
  week_seconds: number;
}) {
  return await queryRows(
    sql.select_window_costs,
    { user_id, now, session_seconds, week_seconds },
    CourseAgentUsageWindowCostSchema,
  );
}
