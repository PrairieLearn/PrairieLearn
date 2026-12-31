import { afterAll, afterEach, assert, beforeAll, describe, test, vi } from 'vitest';
import { z } from 'zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { config } from '../lib/config.js';
import type { User } from '../lib/db-types.js';
import { RedisRateLimiter } from '../lib/redis-rate-limiter.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';

import { fetchCheerio, getCSRFToken } from './helperClient.js';
import * as helperServer from './helperServer.js';
import { withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';

describe('Question render limit', { concurrent: false }, () => {
  let student: User;
  let questionUrl: string;

  beforeAll(helperServer.before());
  afterAll(helperServer.after);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    [student] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
    const instanceId = await makeAssessmentInstance({
      assessment: await selectAssessmentByShortName({
        course_instance_id: courseInstanceId,
        short_name: 'hw1-automaticTestSuite',
      }),
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const overview = await withUser(student, () =>
      fetchCheerio(
        `${siteUrl}/pl/course_instance/${courseInstanceId}/assessment_instance/${instanceId}/`,
      ),
    );
    const href = overview.$('a:contains("Add two numbers")').attr('href');
    questionUrl = siteUrl + z.string().parse(href);

    // The first load only connects to Redis, so it isn't counted.
    await withUser(student, () =>
      withConfig({ questionRenderLimitPerMinute: 1 }, () => fetch(questionUrl)),
    );
  });

  function withLimit<T>(questionRenderLimitPerMinute: number, fn: () => Promise<T>) {
    // Keep the test's requests in one minute, and out of the counts of earlier runs.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const cacheKeyPrefix = `${config.cacheKeyPrefix}test:${crypto.randomUUID()}:`;
    return withConfig({ questionRenderLimitPerMinute, cacheKeyPrefix }, fn);
  }

  test('a student over the limit can still submit an answer', async () => {
    await withUser(student, async () => {
      await withLimit(2, async () => {
        const page = await fetchCheerio(questionUrl);
        assert.equal(page.status, 200);
        assert.equal((await fetch(questionUrl)).status, 200);

        const refused = await fetchCheerio(questionUrl);
        assert.equal(refused.status, 429);
        assert.equal(refused.headers.get('Retry-After'), '60');
        assert.include(refused.$('.card-body').text(), 'Wait a minute, then reload this page.');

        const submitted = await fetch(questionUrl, {
          method: 'POST',
          redirect: 'manual',
          body: new URLSearchParams({
            __action: 'save',
            __csrf_token: getCSRFToken(page.$('form.question-form')),
            __variant_id: z.string().parse(page.$('input[name="__variant_id"]').val()),
            c: '1',
          }),
        });
        assert.equal(submitted.status, 302);
      });

      const page = await fetchCheerio(questionUrl);
      assert.lengthOf(page.$('[data-testid="submission-with-feedback"]'), 1);
    });
  });

  test('questions still open when Redis is unavailable', async () => {
    const count = vi
      .spyOn(RedisRateLimiter.prototype, 'addToIntervalUsage')
      .mockRejectedValue(new Error('Command timed out'));
    await withUser(student, () =>
      withLimit(1, async () => {
        assert.equal((await fetch(questionUrl)).status, 200);
        assert.equal((await fetch(questionUrl)).status, 200);
      }),
    );
    assert.equal(count.mock.calls.length, 2);
  });
});
