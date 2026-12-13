import { z } from 'zod';

import type { UsageDecision, UsageReport } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';

import { calculateResponseCost } from '../../../lib/ai-util.js';
import { config } from '../../../lib/config.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import {
  insertCourseAgentUsageReport,
  selectCourseAgentUserWindowCosts,
} from '../../models/course-agent-usage-report.js';

import { resolveUserCourseAgentLimits } from './subscriptions.js';

const SESSION_WINDOW_MS = 5 * 60 * 60 * 1000;
const WEEK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// Monday, 1970-01-05T00:00:00Z, so weekly windows reset every Monday at 00:00 UTC.
const MONDAY_UTC_ANCHOR_MS = Date.UTC(1970, 0, 5);

function fixedWindow(nowMs: number, periodMs: number, anchorMs = 0) {
  const startMs = anchorMs + Math.floor((nowMs - anchorMs) / periodMs) * periodMs;
  return { since: new Date(startMs), resetsAt: new Date(startMs + periodMs) };
}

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
  resetsAt: z.date(),
});

/** The user's usage of each fixed UTC limit window as of `now`. */
export async function selectCourseAgentUsageLimits(user_id: string, now = new Date(Date.now())) {
  const nowMs = now.getTime();
  const session = fixedWindow(nowMs, SESSION_WINDOW_MS);
  const week = fixedWindow(nowMs, WEEK_WINDOW_MS, MONDAY_UTC_ANCHOR_MS);
  const { sessionLimitDollars, weeklyLimitDollars, usageResetAt } =
    await resolveUserCourseAgentLimits(user_id, now);
  const sessionSince = usageResetAt
    ? new Date(Math.max(session.since.getTime(), usageResetAt.getTime()))
    : session.since;
  const weekSince = usageResetAt
    ? new Date(Math.max(week.since.getTime(), usageResetAt.getTime()))
    : week.since;
  const costs = await selectCourseAgentUserWindowCosts({
    user_id,
    session_since: sessionSince,
    week_since: weekSince,
  });
  return [
    {
      window: 'session' as const,
      used: costs.session_cost / sessionLimitDollars,
      resetsAt: session.resetsAt,
    },
    {
      window: 'week' as const,
      used: costs.week_cost / weeklyLimitDollars,
      resetsAt: week.resetsAt,
    },
  ];
}

/**
 * Record a usage report once and decide whether the next model request may run. Spending is
 * limited per user across courses and conversations in fixed five-hour UTC windows and weekly
 * windows resetting Monday at 00:00 UTC. A retried report is recognized by its ID and gets a fresh
 * decision without being counted again.
 */
export async function recordCourseAgentUsageReport(
  agentId: string,
  report: UsageReport,
): Promise<UsageDecision> {
  const conversation = await selectOptionalCourseAgentConversationByAgentId(agentId);
  if (!conversation) throw new HttpStatusError(404, 'Conversation not found.');
  const cost = priceUsage(report);
  const now = new Date(Date.now());
  // A report that only asks for a decision is not worth a row.
  if (cost > 0) {
    await insertCourseAgentUsageReport({ conversation, report, cost, created_at: now });
  }
  const limits = await selectCourseAgentUsageLimits(conversation.user_id, now);
  const resets = limits.flatMap(({ used, resetsAt }) => (used >= 1 ? [resetsAt.getTime()] : []));
  if (resets.length === 0) return { status: 'allowed' };
  // Both limits can be reached at once; the agent can continue only after the later reset.
  return { status: 'limited', retryAt: new Date(Math.max(...resets)).toISOString() };
}
