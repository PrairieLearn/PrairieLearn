import type { Page } from '@playwright/test';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { hasUnsavedSubmission } from '../../models/unsaved-submission.js';
import { parseInstanceQuestionId } from '../helperClient.js';
import { getConfiguredUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const test = createTest({ features: { 'unsaved-submissions-collection': true } });
const captureUrl = '**/trpc/unsavedSubmissions.upsert';

async function openQuestion(page: Page, courseInstance: CourseInstance) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'hw1-automaticTestSuite',
  });
  const overviewUrl = `/pl/course_instance/${courseInstance.id}/assessment/${assessment.id}/`;
  await page.clock.install();
  await page.goto(overviewUrl);
  await page.locator('a[href*="/instance_question/"]').first().click();
  await expect(page.locator('form.question-form')).toHaveAttribute('data-original-form-data', /c=/);
  return overviewUrl;
}

async function captureOnNextTick(page: Page, expectedStatus = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(captureUrl),
    page.clock.fastForward(30_000),
  ]);
  await response.finished();
  expect(response.status()).toBe(expectedStatus);
}

test('retries a failed capture and picks up an edit made during the retry', async ({
  page,
  courseInstance,
}) => {
  await openQuestion(page, courseInstance);
  const answer = page.locator('input[name="c"]');
  const initialAnswer = await answer.inputValue();
  const uploads: string[] = [];
  await page.route(captureUrl, async (route) => {
    uploads.push(route.request().postDataJSON().json.formData.c);
    if (uploads.length === 1) {
      await route.fulfill({ status: 503 });
      return;
    }
    if (uploads.length === 2) await answer.fill(initialAnswer);
    await route.continue();
  });

  await page.clock.fastForward(30_000);
  await answer.fill('unfinished');
  await captureOnNextTick(page, 503);
  await captureOnNextTick(page);
  await captureOnNextTick(page);
  await page.clock.runFor(60_000);
  expect(uploads).toEqual(['unfinished', 'unfinished', initialAnswer]);
});

test('skips captures after Save until the student edits again', async ({
  page,
  courseInstance,
}) => {
  await openQuestion(page, courseInstance);
  const answer = page.locator('input[name="c"]');
  await answer.fill('42');
  await captureOnNextTick(page);

  // Let Save commit but keep the old page alive across the next capture interval.
  await page.route(page.url(), async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(302);
    await route.fulfill({ status: 204 });
  });
  await answer.fill('43');
  await page.getByRole('button', { name: 'Save only', exact: true }).click();
  const nextCapture = page.waitForResponse(captureUrl);
  await page.clock.fastForward(30_000);

  await answer.fill('44');
  await page.clock.fastForward(30_000);
  expect((await nextCapture).request().postDataJSON().json.formData.c).toBe('44');
});

test('keeps the draft on canceled navigation and discards it on accepted navigation', async ({
  page,
  courseInstance,
}) => {
  const overviewUrl = await openQuestion(page, courseInstance);
  const instanceQuestionId = String(parseInstanceQuestionId(page.url()));
  const variantId = await page.locator('.question-form input[name="__variant_id"]').inputValue();
  const user = await getConfiguredUser();
  const draftExists = () =>
    hasUnsavedSubmission({
      instance_question_id: instanceQuestionId,
      user_id: user.id,
      variant_id: variantId,
    });

  await page.locator('input[name="c"]').fill('unfinished');
  await captureOnNextTick(page);

  page.once('dialog', (dialog) => dialog.dismiss());
  await expect(page.goto(overviewUrl)).rejects.toThrow('ERR_ABORTED');
  expect(await draftExists()).toBe(true);

  page.once('dialog', (dialog) => dialog.accept());
  await page.goto(overviewUrl);
  await expect.poll(draftExists).toBe(false);
});
