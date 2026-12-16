import { z } from 'zod';

import type { UsageReport } from '@prairielearn/course-agent-types';
import { execute, loadSqlEquiv, queryRow } from '@prairielearn/postgres';

import type { CourseAgentConversation } from '../../lib/db-types.js';

import { ACTIVE_COURSE_AGENT_SUBSCRIPTION_STATUSES } from './course-agent-subscription.js';

const sql = loadSqlEquiv(import.meta.url);

/** A retried report has the same ID, so it is recorded once. */
export async function insertCourseAgentUsageReport({
  conversation,
  report,
  cost,
  created_at,
}: {
  conversation: CourseAgentConversation;
  report: UsageReport;
  cost: number;
  created_at: Date;
}) {
  await execute(sql.insert_usage_report, {
    course_agent_conversation_id: conversation.id,
    user_id: conversation.user_id,
    report_id: report.reportId,
    model: report.model,
    input_tokens: report.usage.inputTokens,
    input_tokens_cache_read: report.usage.cachedInputTokens,
    input_tokens_cache_write: report.usage.cacheWriteInputTokens,
    output_tokens: report.usage.outputTokens,
    output_tokens_reasoning: report.usage.reasoningTokens,
    web_search_calls: report.usage.webSearchCalls,
    cost,
    created_at,
  });
}

const CourseAgentUserWindowCostsSchema = z.object({
  plan_id: z.string().nullable(),
  session_cost: z.number(),
  week_cost: z.number(),
});

export async function selectCourseAgentUserWindowCosts({
  user_id,
  now,
  session_since,
  week_since,
}: {
  user_id: string;
  now: Date;
  session_since: Date;
  week_since: Date;
}) {
  return await queryRow(
    sql.select_user_window_costs,
    {
      user_id,
      now,
      session_since,
      week_since,
      active_statuses: [...ACTIVE_COURSE_AGENT_SUBSCRIPTION_STATUSES],
    },
    CourseAgentUserWindowCostsSchema,
  );
}

export const CourseAgentConversationUsageSchema = z.object({
  input_tokens: z.coerce.number(),
  input_tokens_cache_read: z.coerce.number(),
  input_tokens_cache_write: z.coerce.number(),
  output_tokens: z.coerce.number(),
  output_tokens_reasoning: z.coerce.number(),
  web_search_calls: z.coerce.number(),
  cost: z.number(),
});

export async function selectCourseAgentConversationUsage(course_agent_conversation_id: string) {
  return await queryRow(
    sql.select_conversation_usage,
    { course_agent_conversation_id },
    CourseAgentConversationUsageSchema,
  );
}
