import { z } from 'zod';

import type { UsageReport } from '@prairielearn/course-agent-types';
import { loadSqlEquiv, queryOptionalScalar, queryRow } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import type { CourseAgentConversation } from '../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** A retried report has the same ID, so it is recorded once. Returns whether it was new. */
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
  const id = await queryOptionalScalar(
    sql.insert_usage_report,
    {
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
    },
    IdSchema,
  );
  return id !== null;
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
