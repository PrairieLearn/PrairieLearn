import { z } from 'zod';

import type { UsageDecision, UsageReport } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { runInTransactionAsync } from '@prairielearn/postgres';

import { calculateResponseCost } from '../../../lib/ai-util.js';
import { config } from '../../../lib/config.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import { insertCourseAgentUsageReport } from '../../models/course-agent-usage-report.js';
import {
  advanceCourseAgentUsageWindows,
  selectOptionalCourseAgentUsageWindowCosts,
} from '../../models/course-agent-usage-window.js';

const WINDOW_SECONDS = { session_seconds: 5 * 60 * 60, week_seconds: 7 * 24 * 60 * 60 };

function priceUsage(report: UsageReport) {
  if (!Object.hasOwn(config.costPerMillionTokens, report.model)) {
    throw new HttpStatusError(400, 'The model has no configured price.');
  }
  const model = report.model as keyof typeof config.costPerMillionTokens;
  const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, webSearchCalls } =
    report.usage;
  const tokens = calculateResponseCost({
    model,
    usage: {
      inputTokenDetails: {
        noCacheTokens: inputTokens - cachedInputTokens - cacheWriteInputTokens,
        cacheReadTokens: cachedInputTokens,
        cacheWriteTokens: cacheWriteInputTokens,
      },
      outputTokens,
    },
  });
  return tokens + webSearchCalls * config.courseAgentWebSearchCallCostDollars;
}

export const CourseAgentUsageLimitSchema = z.object({
  window: z.enum(['session', 'week']),
  /** The share of the limit used, from 0 to 1. It can exceed 1 by about one request. */
  used: z.number(),
  /** Null when the window has not started, so the next request starts a full one. */
  resetsAt: z.date().nullable(),
});
export type CourseAgentUsageLimit = z.infer<typeof CourseAgentUsageLimitSchema>;

/** A window that has ended counts as unused: the next request starts a full one. */
function usageLimit(
  window: CourseAgentUsageLimit['window'],
  {
    active,
    resetsAt,
    cost,
    limit,
  }: { active: boolean; resetsAt: Date; cost: number; limit: number },
): CourseAgentUsageLimit {
  if (!active) return { window, used: 0, resetsAt: null };
  // A limit of zero blocks the agent entirely.
  return { window, used: limit > 0 ? cost / limit : 1, resetsAt };
}

async function selectUsageLimits(user_id: string): Promise<CourseAgentUsageLimit[]> {
  const windows = await selectOptionalCourseAgentUsageWindowCosts({ user_id, ...WINDOW_SECONDS });
  if (!windows) {
    return [
      { window: 'session', used: 0, resetsAt: null },
      { window: 'week', used: 0, resetsAt: null },
    ];
  }
  return [
    usageLimit('session', {
      active: windows.session_active,
      resetsAt: windows.session_resets_at,
      cost: windows.session_cost,
      limit: config.courseAgentSessionLimitDollars,
    }),
    usageLimit('week', {
      active: windows.week_active,
      resetsAt: windows.week_resets_at,
      cost: windows.week_cost,
      limit: config.courseAgentWeeklyLimitDollars,
    }),
  ];
}

/**
 * Record a usage report once and decide whether the next model request may run. Each user has a
 * five-hour session limit and a weekly limit, across courses and conversations. Each window
 * starts with the first request after the previous one ended and resets in full when it ends. A
 * retried report is recognized by its ID and gets a fresh decision without being counted again.
 */
export async function recordCourseAgentUsageReport(
  agentId: string,
  report: UsageReport,
): Promise<UsageDecision> {
  const conversation = await selectOptionalCourseAgentConversationByAgentId(agentId);
  if (!conversation) throw new HttpStatusError(404, 'Conversation not found.');
  const cost = priceUsage(report);
  const limits = await runInTransactionAsync(async () => {
    // Advance the windows before recording, so usage that starts a window counts toward it.
    await advanceCourseAgentUsageWindows({ user_id: conversation.user_id, ...WINDOW_SECONDS });
    // A report that only asks for a decision is not worth a row.
    if (cost > 0) await insertCourseAgentUsageReport({ conversation, report, cost });
    return await selectUsageLimits(conversation.user_id);
  });
  const reached = limits.filter((limit) => limit.resetsAt && limit.used >= 1);
  if (reached.length === 0) return { status: 'allowed' };
  // Both limits can be reached at once; the agent can continue only after the later reset.
  const retryAt = Math.max(...reached.map((limit) => limit.resetsAt?.getTime() ?? 0));
  return { status: 'limited', retryAt: new Date(retryAt).toISOString() };
}

/** The user's current usage of each limit, for display. Reading does not start a window. */
export async function selectCourseAgentUsageLimits(
  user_id: string,
): Promise<CourseAgentUsageLimit[]> {
  return await selectUsageLimits(user_id);
}
