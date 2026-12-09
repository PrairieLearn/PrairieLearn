import type { Page, Response } from '@playwright/test';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { hasUnsavedSubmission } from '../../models/unsaved-submission.js';
import { parseInstanceQuestionId } from '../helperClient.js';
import { getConfiguredUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const test = createTest({ features: { 'unsaved-submissions-collection': true } });

async function openQuestion(page: Page, courseInstance: CourseInstance) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'hw1-automaticTestSuite',
  });
  const overviewUrl = `/pl/course_instance/${courseInstance.id}/assessment/${assessment.id}/`;
  await page.goto(overviewUrl);
  await page.locator('a[href*="/instance_question/"]').first().click();
  await expect(page.locator('input[name="c"]')).toBeVisible();
  await expect(page.locator('form.question-form')).toHaveAttribute('data-original-form-data', /c=/);
  return overviewUrl;
}

async function captureWork(page: Page) {
  await page.locator('input[name="c"]').fill('unfinished');
  const response = page.waitForResponse((res) =>
    res.url().includes('/trpc/unsavedSubmissions.upsert'),
  );
  await page.clock.fastForward(30_000);
  const captured = await response;
  expect(captured.status()).toBe(200);
  return captured.request().postDataJSON().json as {
    uuid: string;
    formData: Record<string, string | string[]>;
  };
}

test('retries failed captures and uploads only changes since the last successful snapshot', async ({
  page,
  courseInstance,
}) => {
  await page.clock.install();
  await openQuestion(page, courseInstance);
  const initialAnswer = await page.locator('input[name="c"]').inputValue();
  const uploads: string[] = [];
  let releaseRetry!: () => void;
  let retryArrived!: () => void;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  const retryStarted = new Promise<void>((resolve) => {
    retryArrived = resolve;
  });
  await page.route('**/trpc/unsavedSubmissions.upsert', async (route) => {
    uploads.push(route.request().postDataJSON().json.formData.c);
    if (uploads.length === 1) {
      await route.fulfill({ status: 503, body: 'Capture temporarily unavailable' });
      return;
    }
    if (uploads.length === 2) {
      retryArrived();
      await retryGate;
    }
    await route.continue();
  });

  const isCapture = (response: Response) =>
    response.url().includes('/trpc/unsavedSubmissions.upsert');
  await page.locator('input[name="c"]').fill('first');
  const failed = page.waitForResponse(isCapture);
  await page.clock.fastForward(30_000);
  expect((await failed).status()).toBe(503);
  await (await failed).finished();

  await page.clock.fastForward(30_000);
  await retryStarted;
  await page.locator('input[name="c"]').fill('second');
  const retried = page.waitForResponse(isCapture);
  releaseRetry();
  expect((await retried).status()).toBe(200);
  await (await retried).finished();

  const changed = page.waitForResponse(isCapture);
  await page.clock.fastForward(30_000);
  expect((await changed).status()).toBe(200);
  await (await changed).finished();

  await page.clock.runFor(90_000);
  await page.locator('input[name="c"]').fill(initialAnswer);
  const changedAgain = page.waitForResponse(isCapture);
  await page.clock.fastForward(30_000);
  expect((await changedAgain).status()).toBe(200);
  await (await changedAgain).finished();
  await page.clock.runFor(90_000);
  expect(uploads).toEqual(['first', 'first', 'second', initialAnswer]);
});

test('retries a rejected answer only after an edit and stops when collection is disabled', async ({
  page,
  courseInstance,
}) => {
  await page.clock.install();
  await openQuestion(page, courseInstance);
  const attempts: string[] = [];
  await page.route('**/trpc/unsavedSubmissions.upsert', async (route) => {
    attempts.push(route.request().postDataJSON().json.formData.c);
    await route.fulfill({ status: attempts.length === 1 ? 413 : 403, body: 'Request rejected' });
  });
  const editAndCapture = async (answer: string) => {
    await page.locator('input[name="c"]').fill(answer);
    const response = page.waitForResponse((res) =>
      res.url().includes('/trpc/unsavedSubmissions.upsert'),
    );
    await page.clock.fastForward(30_000);
    await (await response).finished();
  };
  await editAndCapture('too large');
  await page.clock.runFor(60_000);
  await editAndCapture('smaller');
  await page.locator('input[name="c"]').fill('another edit');
  await page.clock.runFor(60_000);
  expect(attempts).toEqual(['too large', 'smaller']);
});

test('captures dirty work and discards it only after navigation is accepted', async ({
  page,
  courseInstance,
}) => {
  await page.clock.install();
  const overviewUrl = await openQuestion(page, courseInstance);
  const questionUrl = page.url();
  const discards: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/unsaved_submission/discard')) {
      discards.push(request.url());
    }
  });
  const captured = await captureWork(page);
  expect(captured.formData.c).toBe('unfinished');
  const user = await getConfiguredUser();
  const draftExists = () =>
    hasUnsavedSubmission({
      instance_question_id: String(parseInstanceQuestionId(questionUrl)),
      user_id: user.id,
      variant_id: captured.formData.__variant_id as string,
    });
  expect(await draftExists()).toBe(true);

  page.once('dialog', (dialog) => dialog.dismiss());
  await expect(page.goto(overviewUrl)).rejects.toThrow('ERR_ABORTED');
  await expect(page).toHaveURL(questionUrl);
  expect(discards).toEqual([]);
  expect(await draftExists()).toBe(true);

  page.once('dialog', (dialog) => dialog.accept());
  await page.goto(overviewUrl);
  await expect.poll(draftExists).toBe(false);
});

test('retains captured work when a real submission fails', async ({ page, courseInstance }) => {
  await page.clock.install();
  await openQuestion(page, courseInstance);
  const questionUrl = page.url();
  const captured = await captureWork(page);
  const discards: string[] = [];
  page.context().on('request', (request) => {
    if (request.url().endsWith('/unsaved_submission/discard')) {
      discards.push(request.url());
    }
  });
  await page.route(page.url(), async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 403,
        contentType: 'text/html',
        body: '<h1>Submission was not accepted</h1>',
      });
    } else {
      await route.continue();
    }
  });

  await page.getByRole('button', { name: /Save & Grade/ }).click();
  await expect(page.getByRole('heading', { name: 'Submission was not accepted' })).toBeVisible();
  expect(discards).toEqual([]);
  const user = await getConfiguredUser();
  expect(
    await hasUnsavedSubmission({
      instance_question_id: String(parseInstanceQuestionId(questionUrl)),
      user_id: user.id,
      variant_id: captured.formData.__variant_id as string,
    }),
  ).toBe(true);
});
