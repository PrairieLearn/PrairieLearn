import asyncHandler from 'express-async-handler';
import { Redis } from 'ioredis';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import { getCounter, metrics } from '@prairielearn/opentelemetry';

import { config } from '../lib/config.js';
import { RedisRateLimiter } from '../lib/redis-rate-limiter.js';

const limiter = new RedisRateLimiter({
  redis: () => {
    const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!, {
      // Question pages must not wait for Redis when it is down or slow.
      enableOfflineQueue: false,
      commandTimeout: 500,
    });
    redis.on('error', (err) => logger.error('Question render limiter Redis error', err));
    return redis;
  },
  keyPrefix: () => `${config.cacheKeyPrefix}question-renders:`,
  intervalSeconds: 60,
});

/**
 * Limits how many times a minute each user can run the routes that render questions. Each source
 * has its own count, so the course agent can't use up its user's page loads.
 */
export function limitQuestionRenders(source: 'page' | 'course-agent') {
  return asyncHandler(async (req, res, next) => {
    const limit = config.questionRenderLimitPerMinute;
    if (limit === null || !config.nonVolatileRedisUrl) {
      next();
      return;
    }

    let renders: number;
    try {
      // Staff viewing as a student must not use up the student's page loads.
      renders = await limiter.addToIntervalUsage(`${source}:${res.locals.authn_user.id}`, 1);
    } catch (err) {
      // Students must be able to open their questions when Redis is down.
      logger.error('Failed to count a question render', err);
      next();
      return;
    }

    if (renders > limit) {
      getCounter(metrics.getMeter('prairielearn'), 'question_render_limit.refused').add(1, {
        source,
      });
      res.set('Retry-After', '60');
      throw new HttpStatusError(
        429,
        req.method === 'POST'
          ? 'You have opened too many questions in the last minute, so this answer was not submitted. Wait a minute, then try again.'
          : 'You have opened too many questions in the last minute. Wait a minute, then reload this page. Answers you already submitted are saved.',
      );
    }
    next();
  });
}
