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
});
