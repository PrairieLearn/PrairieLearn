import { randomUUID } from 'node:crypto';

import type { Page, Response, Route } from '@playwright/test';

import { withResolvers } from '@prairielearn/utils';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import {
  selectOptionalUnsavedSubmission,
  upsertUnsavedSubmission,
} from '../../models/unsaved-submission.js';
import { parseInstanceQuestionId } from '../helperClient.js';
import { getConfiguredUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const test = createTest({ features: { 'unsaved-submissions-collection': true } });

const recoveryTest = createTest({
  features: { 'unsaved-submissions-collection': true, 'unsaved-submissions-ui': true },
});

async function openQuestion(
  page: Page,
  courseInstance: CourseInstance,
  questionType: 'Freeform' | 'Calculation' = 'Freeform',
) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'hw1-automaticTestSuite',
  });
  const overviewUrl = `/pl/course_instance/${courseInstance.id}/assessment/${assessment.id}/`;
  await page.goto(overviewUrl);
  await page
    .getByRole('table', { name: 'Questions' })
    .getByRole('link', {
      name:
        questionType === 'Calculation'
          ? /Addition of vectors in Cartesian coordinates$/
          : /Add two numbers$/,
    })
    .click();
  await expect(
    page.locator(
      questionType === 'Calculation' ? '[data-instavalue="submittedAnswer.wx"]' : 'input[name="c"]',
    ),
  ).toBeVisible();
  await expect(page.locator('form.question-form')).toHaveAttribute(
    'data-original-form-data',
    questionType === 'Calculation' ? /postData=/ : /c=/,
  );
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

async function openRecoverableDraft(
  page: Page,
  courseInstance: CourseInstance,
  questionType: 'Freeform' | 'Calculation' = 'Freeform',
) {
  await openQuestion(page, courseInstance, questionType);
  const user = await getConfiguredUser();
  const draftKey = {
    instance_question_id: String(parseInstanceQuestionId(page.url())),
    user_id: user.id,
    variant_id: (await page.locator('.question-container').getAttribute('data-variant-id'))!,
  };
  await upsertUnsavedSubmission({
    ...draftKey,
    credit: 100,
    raw_submitted_answer: questionType === 'Calculation' ? { wx: '17', wy: '19' } : { c: '17' },
    uuid: randomUUID(),
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'You have unsaved work' })).toBeVisible();
  return () => selectOptionalUnsavedSubmission(draftKey);
}

test('retries failed captures after a prevented save and uploads only changed snapshots', async ({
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
  await page.locator('form.question-form').evaluate((form) => {
    form.addEventListener('submit', (event) => event.preventDefault(), { once: true });
  });
  await page.getByRole('button', { name: 'Save only', exact: true }).click();
  expect(
    await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
  const failed = page.waitForResponse(isCapture);
  await page.clock.runFor(30_000);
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
  const readDraft = () =>
    selectOptionalUnsavedSubmission({
      instance_question_id: String(parseInstanceQuestionId(questionUrl)),
      user_id: user.id,
      variant_id: captured.formData.__variant_id as string,
    });
  expect(await readDraft()).not.toBeNull();

  page.once('dialog', (dialog) => dialog.dismiss());
  await expect(page.goto(overviewUrl)).rejects.toThrow('ERR_ABORTED');
  await expect(page).toHaveURL(questionUrl);
  expect(discards).toEqual([]);
  expect(await readDraft()).not.toBeNull();

  page.once('dialog', (dialog) => dialog.accept());
  await page.goto(overviewUrl);
  await expect.poll(readDraft).toBeNull();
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
    await selectOptionalUnsavedSubmission({
      instance_question_id: String(parseInstanceQuestionId(questionUrl)),
      user_id: user.id,
      variant_id: captured.formData.__variant_id as string,
    }),
  ).not.toBeNull();
});

recoveryTest(
  'preserves a recoverable draft while editing and restores its saved answers',
  async ({ page, courseInstance }) => {
    await page.clock.install();
    const selectDraft = await openRecoverableDraft(page, courseInstance);
    await page.locator('input[name="c"]').fill('29');
    await page.clock.fastForward(30_000);
    expect((await selectDraft())!.raw_submitted_answer).toEqual({ c: '17' });

    await page.getByRole('button', { name: 'Restore answers' }).click();
    await expect(page.getByRole('heading', { name: 'You have unsaved work' })).toHaveCount(0);
    await expect(page.locator('input[name="c"]')).toHaveValue('17');
    expect(await selectDraft()).toBeNull();
  },
);

recoveryTest(
  'discards a recoverable draft and resumes collection of current answers',
  async ({ page, courseInstance }) => {
    await page.clock.install();
    const selectDraft = await openRecoverableDraft(page, courseInstance);
    await page.locator('input[name="c"]').fill('19');
    await page.getByRole('button', { name: 'Discard draft' }).click();
    await expect(page.getByRole('heading', { name: 'You have unsaved work' })).toHaveCount(0);

    await page.clock.fastForward(30_000);
    await expect.poll(async () => (await selectDraft())?.raw_submitted_answer).toEqual({ c: '19' });
  },
);

recoveryTest(
  'keeps the original draft until its replacement is saved',
  async ({ page, courseInstance }) => {
    await page.clock.install();
    const selectDraft = await openRecoverableDraft(page, courseInstance, 'Calculation');
    const heading = page.getByRole('heading', { name: 'You have unsaved work' });
    const upload = withResolvers<Route>();
    await page.route('**/trpc/unsavedSubmissions.upsert', (route) => upload.resolve(route));

    await page.locator('[data-instavalue="submittedAnswer.wx"]').fill('31');
    await page.clock.fastForward(119_000);
    await expect(heading).toBeVisible();
    await page.clock.fastForward(1_001);
    const request = await upload.promise;
    await expect(heading).toBeVisible();
    expect((await selectDraft())!.raw_submitted_answer).toEqual({ wx: '17', wy: '19' });

    await request.continue();
    await expect(heading).toHaveCount(0);
    expect((await selectDraft())!.raw_submitted_answer).toMatchObject({ wx: '31' });
  },
);

recoveryTest(
  'keeps a draft available after Restore fails even if the student keeps editing',
  async ({ page, courseInstance }) => {
    await page.clock.install();
    const selectDraft = await openRecoverableDraft(page, courseInstance);
    await page.route('**/trpc/unsavedSubmissions.restore', (route) =>
      route.fulfill({
        status: 400,
        json: {
          error: {
            json: {
              code: -32600,
              message: 'Your draft has been kept.',
              data: { code: 'BAD_REQUEST', httpStatus: 400 },
            },
          },
        },
      }),
    );
    await page.locator('input[name="c"]').fill('29');
    await page.getByRole('button', { name: 'Restore answers' }).click();
    await expect(page.getByText('Your draft has been kept.')).toBeVisible();
    await page.locator('input[name="c"]').fill('31');
    await page.clock.runFor(150_000);

    await expect(page.getByRole('button', { name: 'Restore answers' })).toBeEnabled();
    expect((await selectDraft())!.raw_submitted_answer).toEqual({ c: '17' });
  },
);
