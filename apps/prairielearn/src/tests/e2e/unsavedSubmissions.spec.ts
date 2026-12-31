import { randomUUID } from 'node:crypto';

import type { Page, Route } from '@playwright/test';

import { withResolvers } from '@prairielearn/utils';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByShortName } from '../../models/assessment.js';
import {
  deleteUnsavedSubmission,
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

const captureUrl = '**/trpc/unsavedSubmissions.upsert';

async function openQuestion(
  page: Page,
  courseInstance: CourseInstance,
  questionType: 'Freeform' | 'Calculation' = 'Freeform',
) {
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: 'hw1-automaticTestSuite',
  });
  const overviewUrl = `/pl/course_instance/${courseInstance.id}/assessment/${assessment.id}/`;
  await page.clock.install();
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

async function captureOnNextTick(page: Page, expectedStatus = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(captureUrl),
    page.clock.fastForward(30_000),
  ]);
  await response.finished();
  expect(response.status()).toBe(expectedStatus);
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

test('keeps edits after a prevented save until the student accepts navigation', async ({
  page,
  courseInstance,
}) => {
  const overviewUrl = await openQuestion(page, courseInstance);
  const instanceQuestionId = String(parseInstanceQuestionId(page.url()));
  const variantId = await page.locator('.question-form input[name="__variant_id"]').inputValue();
  const user = await getConfiguredUser();
  const readDraft = () =>
    selectOptionalUnsavedSubmission({
      instance_question_id: instanceQuestionId,
      user_id: user.id,
      variant_id: variantId,
    });

  await page.locator('input[name="c"]').fill('unfinished');
  await page.locator('form.question-form').evaluate((form) => {
    form.addEventListener('submit', (event) => event.preventDefault(), { once: true });
  });
  await page.getByRole('button', { name: 'Save only', exact: true }).click();
  await captureOnNextTick(page);

  page.once('dialog', (dialog) => dialog.dismiss());
  await expect(page.goto(overviewUrl)).rejects.toThrow('ERR_ABORTED');
  expect((await readDraft())?.raw_submitted_answer).toEqual({ c: 'unfinished' });

  page.once('dialog', (dialog) => dialog.accept());
  await page.goto(overviewUrl);
  await expect.poll(readDraft).toBeNull();
});

recoveryTest(
  'preserves a recoverable draft while editing and restores its saved answers',
  async ({ page, courseInstance }) => {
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
  'resumes collection when the draft disappears before Restore',
  async ({ page, courseInstance }) => {
    const selectDraft = await openRecoverableDraft(page, courseInstance);
    const answer = page.locator('input[name="c"]');
    await answer.fill('29');
    await deleteUnsavedSubmission((await selectDraft())!);

    await page.getByRole('button', { name: 'Restore answers' }).click();
    await expect(
      page.getByText('This draft is no longer available. Your current answers are unchanged.'),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'You have unsaved work' })).toHaveCount(0);
    await expect(answer).toHaveValue('29');

    await captureOnNextTick(page);
    expect((await selectDraft())!.raw_submitted_answer).toEqual({ c: '29' });
  },
);

recoveryTest(
  'discards a recoverable draft and resumes collection of current answers',
  async ({ page, courseInstance }) => {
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
    const selectDraft = await openRecoverableDraft(page, courseInstance, 'Calculation');
    const heading = page.getByRole('heading', { name: 'You have unsaved work' });
    const upload = withResolvers<Route>();
    await page.route(captureUrl, (route) => upload.resolve(route));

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
