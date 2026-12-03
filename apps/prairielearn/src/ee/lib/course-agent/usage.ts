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
  lockCourseAgentUsageWindows,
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
 * The user's usage of each limit as of `now`. Reading does not start a window; one that has not
 * started or has ended counts as unused, since the next request starts a full one.
 */
export async function selectCourseAgentUsageLimits(
  user_id: string,
  now = new Date(),
): Promise<CourseAgentUsageLimit[]> {
  const costs = await selectCourseAgentUsageWindowCosts({ user_id, now, ...WINDOW_SECONDS });
  return WINDOWS.map((window) => {
    const row = costs.find((cost) => cost.name === window);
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
    // The windows, the report and the decision share one time, so usage that starts a window
    // counts toward it and a window cannot end between recording and deciding.
    const now = await lockCourseAgentUsageWindows(conversation.user_id);
    // A report that only asks for a decision is not worth a row.
    const recorded =
      cost > 0 &&
      (await insertCourseAgentUsageReport({ conversation, report, cost, created_at: now }));
    // A window starts with new usage or a request for a decision, not with a retry of a report
    // that was already recorded, which could start a window hours before the user returns.
    if (recorded || cost === 0) {
      await advanceCourseAgentUsageWindows({
        user_id: conversation.user_id,
        now,
        ...WINDOW_SECONDS,
      });
    }
    return await selectCourseAgentUsageLimits(conversation.user_id, now);
  });
  const resets = limits.flatMap(({ used, resetsAt }) =>
    resetsAt && used >= 1 ? [resetsAt.getTime()] : [],
  );
  if (resets.length === 0) return { status: 'allowed' };
  // Both limits can be reached at once; the agent can continue only after the later reset.
  return { status: 'limited', retryAt: new Date(Math.max(...resets)).toISOString() };
}
