import { execute, loadSqlEquiv, queryOptionalRow, queryRow } from '@prairielearn/postgres';

import {
  type CourseAgentLimitOverride,
  CourseAgentLimitOverrideSchema,
} from '../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function selectOptionalActiveCourseAgentLimitOverride(
  user_id: string,
  now = new Date(),
): Promise<CourseAgentLimitOverride | null> {
  return await queryOptionalRow(
    sql.select_active_for_user,
    { user_id, now },
    CourseAgentLimitOverrideSchema,
  );
}

export async function upsertCourseAgentLimitOverride({
  user_id,
  multiplier,
  reason = '',
  expires_at = null,
}: {
  user_id: string;
  multiplier: number;
  reason?: string;
  expires_at?: Date | null;
}): Promise<CourseAgentLimitOverride> {
  return await queryRow(
    sql.upsert_override,
    { user_id, multiplier, reason, expires_at },
    CourseAgentLimitOverrideSchema,
  );
}

export async function deleteCourseAgentLimitOverride(user_id: string): Promise<void> {
  await execute(sql.delete_override, { user_id });
}
