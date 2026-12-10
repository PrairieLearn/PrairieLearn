import { Redis } from 'ioredis';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as Sentry from '@prairielearn/sentry';
import { IdSchema } from '@prairielearn/zod';

import { config } from '../../../lib/config.js';
import { RedisRateLimiter } from '../../../lib/redis-rate-limiter.js';
import type { McpAuth } from '../auth.js';
import { McpAccessError } from '../course-access.js';

export const CourseIdSchema = IdSchema.describe(
  'The course\'s ID: the number after "/pl/course/" in the address of any of its PrairieLearn pages.',
);

export function makeToolLimiter(name: string) {
  return new RedisRateLimiter({
    redis: () => {
      const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!);
      redis.on('error', (err) => logger.error(`MCP ${name} limiter Redis error`, err));
      return redis;
    },
    keyPrefix: () => `${config.cacheKeyPrefix}mcp-${name}:`,
    intervalSeconds: 60,
  });
}

export function reply(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], isError };
}

/**
 * Runs a tool. A refusal, or a request the agent can correct, becomes an error result the agent
 * can read and relay; unexpected failures are reported internally and returned as a generic error
 * so internal details are not leaked to the agent.
 */
export async function runTool(
  tool: string,
  auth: McpAuth,
  run: () => Promise<ReturnType<typeof reply>>,
) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof McpAccessError || (err instanceof HttpStatusError && err.status < 500)) {
      return reply(err.message, true);
    }
    Sentry.captureException(err);
    logger.error('MCP tool failed', {
      tool,
      user_id: auth.user_id,
      oauth_grant_id: auth.oauth_grant_id,
      err,
    });
    return reply('An unexpected error occurred while running this tool.', true);
  }
}
