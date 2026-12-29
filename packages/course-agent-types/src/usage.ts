import { z } from 'zod';

const Count = z.number().int().min(0);

/**
 * Provider usage; PrairieLearn prices it. Cached reads and cache writes are both part of
 * `inputTokens`, and reasoning tokens are part of `outputTokens`.
 */
export const UsageSchema = z
  .object({
    inputTokens: Count,
    cachedInputTokens: Count,
    cacheWriteInputTokens: Count,
    outputTokens: Count,
    reasoningTokens: Count,
    webSearchCalls: Count,
  })
  .refine(
    (usage) =>
      usage.cachedInputTokens + usage.cacheWriteInputTokens <= usage.inputTokens &&
      usage.reasoningTokens <= usage.outputTokens,
  );
export type Usage = z.infer<typeof UsageSchema>;

/**
 * The usage since the previous report, answered with PrairieLearn's decision on further model
 * requests. A retry resends the same report ID, so the usage is recorded once.
 */
export const UsageReportSchema = z.object({
  reportId: z.uuid(),
  model: z.string().min(1),
  usage: UsageSchema,
  /** Where the conversation's course files came from. Omitted for courses that are not on GitHub. */
  gitSource: z.object({ repository: z.string(), branch: z.string() }).optional(),
});
export type UsageReport = z.infer<typeof UsageReportSchema>;

// The SDK transmits errors as text. The browser suppresses this error because the usage banner explains it.
export const USAGE_LIMIT_ERROR = 'You have reached your course agent usage limit.';

const ScoutPermissionsSchema = z.object({
  course_role: z.enum(['Viewer', 'Editor', 'Owner']),
  /** Course instance short names. Each is listed once, under the user's highest role there. */
  student_data_editor: z.array(z.string()),
  student_data_viewer: z.array(z.string()),
});
export type ScoutPermissions = z.infer<typeof ScoutPermissionsSchema>;

export const UsageDecisionSchema = z.discriminatedUnion('status', [
  // `permissions` is optional because older PrairieLearn servers do not send it.
  z.object({ status: z.literal('allowed'), permissions: ScoutPermissionsSchema.optional() }),
  z.object({ status: z.literal('limited'), retryAt: z.iso.datetime() }),
  /** The user cannot use Scout here. `message` is the reason, which is shown to them. */
  z.object({ status: z.literal('denied'), message: z.string() }),
]);
export type UsageDecision = z.infer<typeof UsageDecisionSchema>;

export function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    webSearchCalls: 0,
  };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    webSearchCalls: a.webSearchCalls + b.webSearchCalls,
  };
}

export function isEmptyUsage(usage: Usage) {
  return usage.inputTokens === 0 && usage.outputTokens === 0 && usage.webSearchCalls === 0;
}
