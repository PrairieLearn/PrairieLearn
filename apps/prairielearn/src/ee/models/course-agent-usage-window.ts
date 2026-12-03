import { z } from 'zod';

import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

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

const CourseAgentUsageWindowCostsSchema = z.object({
  session_resets_at: z.date(),
  session_active: z.boolean(),
  session_cost: z.number(),
  week_resets_at: z.date(),
  week_active: z.boolean(),
  week_cost: z.number(),
});
export type CourseAgentUsageWindowCosts = z.infer<typeof CourseAgentUsageWindowCostsSchema>;

/** The user's windows and their spending in each, or null if the user has never used the agent. */
export async function selectOptionalCourseAgentUsageWindowCosts({
  user_id,
  session_seconds,
  week_seconds,
}: {
  user_id: string;
  session_seconds: number;
  week_seconds: number;
}) {
  return await queryOptionalRow(
    sql.select_window_costs,
    { user_id, session_seconds, week_seconds },
    CourseAgentUsageWindowCostsSchema,
  );
}
