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
}: {
  user_id: string;
  now: Date;
}) {
  await execute(sql.advance_windows, { user_id, now });
}

const CourseAgentUsageWindowCostSchema = z.object({
  name: z.enum(['session', 'week']),
  resets_at: z.date().nullable(),
  cost: z.number(),
});

/** The user's windows and their spending in each as of `now`; none if the user never used the agent. */
export async function selectCourseAgentUsageWindowCosts({
  user_id,
  now,
}: {
  user_id: string;
  now: Date;
}) {
  return await queryRows(
    sql.select_window_costs,
    { user_id, now },
    CourseAgentUsageWindowCostSchema,
  );
}
