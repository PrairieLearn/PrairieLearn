import { Redis } from 'ioredis';

import { logger } from '@prairielearn/logger';

import { config } from '../../lib/config.js';
import { RedisRateLimiter } from '../../lib/redis-rate-limiter.js';

/** Counts how often an agent tool is used each minute. `name` must be unique to the tool. */
export function makeToolLimiter(name: string) {
  return new RedisRateLimiter({
    redis: () => {
      const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!);
      redis.on('error', (err) => logger.error(`${name} limiter Redis error`, err));
      return redis;
    },
    keyPrefix: () => `${config.cacheKeyPrefix}${name}:`,
    intervalSeconds: 60,
  });
}
