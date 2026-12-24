import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as namedLocks from '@prairielearn/named-locks';

import * as helperDb from './helperDb.js';

describe('named locks', () => {
  beforeAll(helperDb.before);
  afterAll(helperDb.after);

  it('calls onNotAcquired when waiting for a lock times out', async () => {
    const tryLock = () =>
      namedLocks.doWithLock(
        'test-timeout',
        { timeout: 50, onNotAcquired: () => 'not acquired' },
        async () => 'acquired',
      );
    await namedLocks.doWithLock('test-timeout', {}, async () => {
      expect(await tryLock()).toBe('not acquired');
    });
    expect(await tryLock()).toBe('acquired');
  });

  it('limits the whole wait when others are waiting for the same lock', async () => {
    const gaveUp: number[] = [];
    const tryLock = (caller: number) =>
      namedLocks.doWithLock(
        'test-timeout',
        { timeout: 1000, onNotAcquired: () => gaveUp.push(caller) },
        async () => {},
      );
    await namedLocks.doWithLock('test-timeout', {}, async () => {
      const waiting: Promise<unknown>[] = [];
      for (const caller of [1, 2, 3]) {
        waiting.push(tryLock(caller));
        await sleep(300);
      }
      await Promise.all(waiting);
    });
    // With `lock_timeout`, caller 2 started a new wait once caller 1 gave up.
    expect(gaveUp).toEqual([1, 2, 3]);
  });
});
