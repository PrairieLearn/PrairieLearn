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
  selectCourseAgentUsageWindowCosts,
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
  /** Null when the window has not started or has ended, so the next request starts a full one. */
  resetsAt: z.date().nullable(),
});
export type CourseAgentUsageLimit = z.infer<typeof CourseAgentUsageLimitSchema>;

const WINDOWS = ['session', 'week'] as const;

/**
 * The user's current usage of each limit. Reading does not start a window; one that has not
 * started or has ended counts as unused, since the next request starts a full one.
 */
export async function selectCourseAgentUsageLimits(
  user_id: string,
): Promise<CourseAgentUsageLimit[]> {
  const costs = await selectCourseAgentUsageWindowCosts({ user_id, ...WINDOW_SECONDS });
  return WINDOWS.map((window) => {
    const row = costs.find((cost) => cost.window === window);
    if (!row?.resets_at) return { window, used: 0, resetsAt: null };
    const limit =
      window === 'session'
        ? config.courseAgentSessionLimitDollars
        : config.courseAgentWeeklyLimitDollars;
    // A limit of zero blocks the agent entirely.
    return { window, used: limit > 0 ? row.cost / limit : 1, resetsAt: row.resets_at };
  });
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
    return await selectCourseAgentUsageLimits(conversation.user_id);
  });
  const resets = limits.flatMap(({ used, resetsAt }) =>
    resetsAt && used >= 1 ? [resetsAt.getTime()] : [],
  );
  if (resets.length === 0) return { status: 'allowed' };
  // Both limits can be reached at once; the agent can continue only after the later reset.
  return { status: 'limited', retryAt: new Date(Math.max(...resets)).toISOString() };
}
