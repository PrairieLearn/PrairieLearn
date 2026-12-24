import { setTimeout as delay } from 'node:timers/promises';

import type { Page } from '@playwright/test';

import { makeAssessmentInstance } from '../../lib/assessment.js';
import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByShortName } from '../../models/assessment.js';
import { selectOptionalUnsavedSubmission } from '../../models/unsaved-submission.js';
import { parseInstanceQuestionId } from '../helperClient.js';
import { getConfiguredUser } from '../utils/auth.js';

import { createTest, expect, test } from './fixtures.js';

const testWithCollection = createTest({ features: { 'unsaved-submissions-collection': true } });

async function openTimedQuestion(page: Page, courseInstance: CourseInstance, shortName: string) {
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: shortName,
  });
  const user = await getConfiguredUser();
  const instanceId = await makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode: 'Public',
    time_limit_min: 30,
    date: new Date(),
    client_fingerprint_id: null,
  });

  await page.clock.install();
  await page.goto(`/pl/course_instance/${courseInstance.id}/assessment_instance/${instanceId}/`);
  await page.locator('a[href*="/instance_question/"]').first().click();
  await expect(page.locator('#countdownDisplay')).toHaveText(/min/);
  return user.id;
}

test('keeps unsaved answers when a timer refresh fails before expiry', async ({
  page,
  courseInstance,
}) => {
  await openTimedQuestion(page, courseInstance, 'exam17-mixedRealTimeGrading');
  const answer = page.locator('input[name="s"]');
  await answer.fill('unfinished');
  await page.route('**/time_remaining', (route) => route.abort());
  await page.clock.fastForward(60_000);

  await expect(page.getByText('Failed to refresh exam timer.', { exact: false })).toBeVisible();
  await expect(answer).toHaveValue('unfinished');
});

testWithCollection(
  'finishes an expired exam without prompting and keeps the captured draft',
  async ({ page, baseURL, courseInstance }) => {
    const userId = await openTimedQuestion(page, courseInstance, 'exam13-disableHonorCode');
    const instanceQuestionId = String(parseInstanceQuestionId(page.url()));
    const variantId = await page.locator('.question-form input[name="__variant_id"]').inputValue();
    const selectDraft = () =>
      selectOptionalUnsavedSubmission({
        instance_question_id: instanceQuestionId,
        variant_id: variantId,
        user_id: userId,
      });
    await expect(page.locator('form.question-form')).toHaveAttribute(
      'data-original-form-data',
      /c=/,
    );
    await page.locator('input[name="c"]').fill('42');
    await page.clock.fastForward(30_000);
    await expect.poll(selectDraft).toMatchObject({ raw_submitted_answer: { c: '42' } });

    let finishRequests = 0;
    await page.route(page.url(), async (route) => {
      const request = route.request();
      if (request.method() === 'POST' && request.postDataJSON().__action === 'timeLimitFinish') {
        finishRequests++;
        // Simulate a finish request that takes longer than one countdown display update.
        if (finishRequests === 1) await delay(1_100);
      }
      await route.continue();
    });
    // Reject a navigation prompt so that only an unattended finish can succeed.
    page.on('dialog', (dialog) => dialog.dismiss());
    await page.context().addCookies([
      {
        name: 'pl_test_date',
        value: new Date(Date.now() + 60 * 60_000).toISOString(),
        url: baseURL,
      },
    ]);
    await page.clock.fastForward(60_000);

    await expect(page.getByRole('dialog', { name: 'Time limit expired' })).toBeVisible();
    expect(finishRequests).toBe(1);
    expect(await selectDraft()).toMatchObject({ raw_submitted_answer: { c: '42' } });
  },
);
