import type { Page, TestInfo } from '@playwright/test';
import { z } from 'zod';

import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryScalar,
} from '@prairielearn/postgres';
import { withResolvers } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import { EXAM_GRACE_SERVER_DURATION_MS } from '../../lib/client/exam-grace.js';
import { SubmissionSchema, type User } from '../../lib/db-types.js';
import {
  selectAssessmentInstanceById,
  updateAssessmentInstancesTimeLimit,
} from '../../models/assessment-instance.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { exam1AutomaticTestSuite, withPTReservation } from '../helperExam.js';
import { getOrCreateUser } from '../utils/auth.js';

import { test as base, expect } from './fixtures.js';

const sql = loadSqlEquiv(import.meta.url);
const start = new Date('2026-04-05T00:00:00Z');
const deadline = new Date(start.getTime() + 60_000);
const afterDeadline = (offset: number) => new Date(deadline.getTime() + offset);

function studentIdentity(testInfo: TestInfo) {
  const identifier = `exam-grace-${testInfo.testId}-${testInfo.retry}`;
  return {
    uid: `${identifier}@example.com`,
    name: 'Exam Grace Student',
    uin: identifier,
  };
}

const test = base.extend<{ student: User }>({
  // oxlint-disable-next-line no-empty-pattern
  configOverrides: async ({}, use, testInfo) => {
    const student = studentIdentity(testInfo);
    await use({
      authUid: student.uid,
      authName: student.name,
      authUin: student.uin,
      features: { 'exam-grace-period': true },
    });
  },
  student: async ({ courseInstance }, use, testInfo) => {
    const student = await getOrCreateUser(studentIdentity(testInfo));
    await ensureUncheckedEnrollment({
      userId: student.id,
      courseInstance,
      authzData: dangerousFullSystemAuthz(),
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });
    await use(student);
  },
});

async function setDate(page: Page, baseURL: string, date: Date, mode: 'Exam' | 'Public') {
  await page.context().addCookies([
    { name: 'pl_test_date', value: date.toISOString(), url: baseURL },
    { name: 'pl_test_mode', value: mode, url: baseURL },
  ]);
}

async function setExamDeadline(assessmentInstanceId: string, student: User, deadline: Date | null) {
  const assessmentInstance = await selectAssessmentInstanceById(assessmentInstanceId);
  await updateAssessmentInstancesTimeLimit({
    assessment_id: assessmentInstance.assessment_id,
    assessment_instance_ids: [assessmentInstance.id],
    base_time: deadline === null ? 'null' : 'exact_date',
    time_add: 0,
    exact_date: deadline ?? start,
    reopen_closed: false,
    authn_user_id: student.id,
  });
}

async function setupExam(
  student: User,
  courseInstanceId: string,
  {
    prairieTest = false,
    assessmentTid = prairieTest ? 'exam1-automaticTestSuite' : 'exam21-afterCompleteTimeLimit',
    qid = 'addNumbers',
    timeLimitMin = 1,
  }: { prairieTest?: boolean; assessmentTid?: string; qid?: string; timeLimitMin?: number } = {},
) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstanceId,
    tid: assessmentTid,
  });
  const assessmentInstanceId = await makeAssessmentInstance({
    assessment,
    user_id: student.id,
    authn_user_id: student.id,
    mode: prairieTest ? 'Exam' : 'Public',
    time_limit_min: prairieTest ? null : timeLimitMin,
    date: start,
    client_fingerprint_id: null,
  });
  await execute(sql.set_assessment_instance_date, {
    assessment_instance_id: assessmentInstanceId,
    date: start,
  });
  const instanceQuestionId = await queryScalar(
    sql.select_instance_question,
    { assessment_instance_id: assessmentInstanceId, qid },
    IdSchema,
  );
  return {
    assessmentInstanceId,
    instanceQuestionId,
    overviewUrl: `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}`,
    questionUrl: `/pl/course_instance/${courseInstanceId}/instance_question/${instanceQuestionId}`,
  };
}

test('saves the frozen answer when PrairieTest expiry denies timer updates', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  await withPTReservation(
    {
      userId: student.id,
      accessStart: start,
      accessEnd: deadline,
      examUuid: exam1AutomaticTestSuite.examUuid,
    },
    async () => {
      const exam = await setupExam(student, courseInstance.id, { prairieTest: true });
      await page.clock.install({ time: start });
      await setDate(page, baseURL, start, 'Exam');
      await page.goto(exam.questionUrl);
      const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
      await answer.fill('17');

      await setDate(page, baseURL, afterDeadline(1_000), 'Public');
      expect((await page.request.get(`${exam.overviewUrl}/time_remaining`)).status()).toBe(403);
      await page.clock.fastForward(61_000);
      const modal = page.getByRole('dialog', { name: 'Time limit expired' });
      await expect(modal).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath('expired-answer-modal.png'),
        animations: 'disabled',
      });
      await page.keyboard.type('99');
      await expect(answer).toHaveValue('17');
      // An element may update its DOM after expiry; the saved answer must remain the captured one.
      await answer.evaluate((input: HTMLInputElement) => {
        input.value = '99';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
      await expect(
        page.getByRole('heading', { name: 'Save your work on other tabs' }),
      ).toBeVisible();
      // The request stays pending until the overview's own timeout restores Retry.
      await page.route('**/trpc/examGrace.status?*', () => {}, { times: 1 });
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Unable to check your exam' })).toBeVisible({
        timeout: 10_000,
      });
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: 'Save your work on other tabs' }),
      ).toBeVisible();
      await page.addInitScript(() => {
        Object.defineProperty(window, 'sessionStorage', {
          get() {
            throw new DOMException('Storage is blocked', 'SecurityError');
          },
        });
      });
      await page.goto(exam.overviewUrl);
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
      await expect(
        page.getByRole('heading', { name: 'Save your work on other tabs' }),
      ).toBeVisible();
      await expect(page.getByRole('timer', { name: 'Saving time remaining' })).toHaveText(
        /^[1-9]\d* seconds$/,
      );
      await page.screenshot({
        path: testInfo.outputPath('prairietest-saving-overview.png'),
        animations: 'disabled',
      });
      const submission = await queryRow(
        sql.select_latest_submission,
        { instance_question_id: exam.instanceQuestionId },
        SubmissionSchema,
      );
      expect(submission).toMatchObject({
        raw_submitted_answer: { c: '17' },
        submitted_answer: { c: 17 },
        grace_period: true,
        graded_at: null,
      });

      await setDate(page, baseURL, afterDeadline(31_000), 'Public');
      await page.clock.fastForward(30_000);
      await expect(
        page.getByRole('heading', { name: 'Assessment is no longer available' }),
      ).toBeVisible();
      expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);
      await page.goto(exam.overviewUrl);
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
      await expect(
        page.getByRole('heading', { name: 'Assessment is no longer available' }),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath('prairietest-expired-overview.png'),
        animations: 'disabled',
      });
    },
  );
});

test('restricts a clean tab, discards a dirty tab, and waits for the native server cutoff', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const cleanTab = await page.context().newPage();
  await cleanTab.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('Storage is blocked', 'SecurityError');
      },
    });
  });
  await cleanTab.goto(exam.overviewUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  await expect(cleanTab).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(
    cleanTab.getByRole('heading', { name: 'Save your work on other tabs' }),
  ).toBeVisible();
  await expect(cleanTab.getByRole('dialog', { name: 'Time limit expired' })).not.toBeVisible();
  await cleanTab.goto(exam.overviewUrl);
  await expect(cleanTab).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(
    cleanTab.getByRole('heading', { name: 'Save your work on other tabs' }),
  ).toBeVisible();
  await cleanTab.screenshot({
    path: testInfo.outputPath('native-saving-overview.png'),
    animations: 'disabled',
  });
  await modal.getByRole('button', { name: 'Discard answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  expect(
    await queryOptionalRow(
      sql.select_latest_submission,
      { instance_question_id: exam.instanceQuestionId },
      SubmissionSchema,
    ),
  ).toBeNull();

  await setDate(page, baseURL, afterDeadline(31_000), 'Public');
  await page.clock.fastForward(30_000);
  await expect(cleanTab.getByRole('heading', { name: 'Finishing your exam' })).toBeVisible();
  expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);
  await cleanTab.screenshot({
    path: testInfo.outputPath('native-finishing-overview.png'),
    animations: 'disabled',
  });

  await setDate(page, baseURL, afterDeadline(61_000), 'Public');
  await page.clock.fastForward(30_000);
  await expect
    .poll(async () => (await selectAssessmentInstanceById(exam.assessmentInstanceId)).open)
    .toBe(false);
});

for (const { outcome, deadlineOffset } of [
  { outcome: 'restores ordinary access after an extension', deadlineOffset: 120_000 },
  { outcome: 'restores ordinary access after time limit removal', deadlineOffset: null },
  { outcome: 'shows the new grace window', deadlineOffset: EXAM_GRACE_SERVER_DURATION_MS },
]) {
  test(`${outcome} when the deadline changes just before Finish`, async ({
    page,
    baseURL,
    courseInstance,
    student,
  }) => {
    const exam = await setupExam(student, courseInstance.id);
    await setDate(page, baseURL, afterDeadline(EXAM_GRACE_SERVER_DURATION_MS + 1_000), 'Public');
    await page.route(
      '**/trpc/examGrace.finish',
      async (route) => {
        await setExamDeadline(
          exam.assessmentInstanceId,
          student,
          deadlineOffset === null ? null : afterDeadline(deadlineOffset),
        );
        await route.continue();
      },
      { times: 1 },
    );
    await page.goto(`${exam.overviewUrl}/grace`);
    if (deadlineOffset === EXAM_GRACE_SERVER_DURATION_MS) {
      await expect(
        page.getByRole('heading', { name: 'Save your work on other tabs' }),
      ).toBeVisible();
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
    } else {
      await expect(page).toHaveURL(exam.overviewUrl);
    }
    expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);
  });
}

test('offers to save when only a sketch has changed', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, {
    assessmentTid: 'exam25-printingAutomated',
    qid: 'sketchTest',
  });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const cleanTab = await page.context().newPage();
  await cleanTab.goto(exam.questionUrl);
  await expect(
    cleanTab
      .locator('.sketchresponse .si-container')
      .first()
      .getByRole('button', {
        name: /^Point/,
      }),
  ).toBeVisible();
  const sketch = page.locator('.sketchresponse .si-container').first();
  await sketch.getByRole('button', { name: /^Point/ }).click();
  const canvas = sketch.locator('.si-canvas');
  await canvas.click({ position: { x: 200, y: 150 } });
  const point = canvas.locator('.point:not(.overlay)').first();
  await expect(point).toBeVisible();
  const expectedPoint = {
    x: Number(await point.getAttribute('cx')),
    y: Number(await point.getAttribute('cy')),
  };

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  await expect(cleanTab).toHaveURL(`${exam.overviewUrl}/grace`);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  const saved = JSON.parse(
    Buffer.from(
      z
        .string()
        .parse(submission.raw_submitted_answer!['test-phase-data-sketchresponse-submission']),
      'base64',
    ).toString(),
  ) as { data: { point: { x: number; y: number }[] } };
  expect(saved.data.point).toEqual([expect.objectContaining(expectedPoint)]);
  expect(submission.grace_period).toBe(true);
});

test('retries a stalled admission after the server cutoff and saves the frozen answer', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');
  const firstAttempt = 20_000;
  await setDate(page, baseURL, afterDeadline(firstAttempt), 'Public');
  await page.clock.fastForward(60_000 + firstAttempt);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  const beginSave = '**/trpc/examGrace.beginSave';
  await page.route(
    beginSave,
    async (route) => {
      expect((await route.fetch()).ok()).toBe(true);
      // The server committed the admission, but the browser never receives its response.
    },
    { times: 1 },
  );
  const firstRequest = page.waitForRequest(beginSave);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  const first = (await firstRequest).postDataJSON() as { json: { saveId: string } };
  const retry = modal.getByRole('button', { name: 'Try again', exact: true });
  await expect(retry).toBeEnabled({ timeout: 10_000 });
  await expect(modal.getByRole('button', { name: 'Discard answers' })).toBeEnabled();
  await expect(modal.getByRole('alert')).toContainText('Your answers are still on this tab.');
  await expect(page).toHaveURL(exam.questionUrl);
  await answer.evaluate((input: HTMLInputElement) => {
    input.value = '99';
  });
  const retryAt = EXAM_GRACE_SERVER_DURATION_MS + 1_000;
  await setDate(page, baseURL, afterDeadline(retryAt), 'Public');
  await page.clock.fastForward(retryAt - firstAttempt);
  const retryRequest = page.waitForRequest(beginSave);
  await retry.click();
  const retried = (await retryRequest).postDataJSON() as { json: { saveId: string } };
  expect(retried.json.saveId).toBe(first.json.saveId);
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '17' }, grace_period: true });
});

test('retries the same admitted save when its successful response stalls', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  await page.route(
    '**/trpc/examGrace.save',
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      // Keep the response pending after the server records the submission.
    },
    { times: 1 },
  );
  const firstSaveRequest = page.waitForRequest('**/trpc/examGrace.save');
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  const firstSave = (await firstSaveRequest).postDataJSON() as { json: { saveId: string } };
  await setDate(page, baseURL, afterDeadline(57_000), 'Public');
  await page.clock.fastForward(56_000);
  await expect(modal.getByRole('alert')).toBeVisible();
  await expect(modal.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await page.screenshot({
    path: testInfo.outputPath('save-retry-error-modal.png'),
    animations: 'disabled',
  });

  await expect(modal).toBeVisible();
  const retriedSaveRequest = page.waitForRequest('**/trpc/examGrace.save');
  await modal.getByRole('button', { name: 'Try again', exact: true }).click();
  const retriedSave = (await retriedSaveRequest).postDataJSON() as { json: { saveId: string } };
  expect(retriedSave.json.saveId).toBe(firstSave.json.saveId);
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '17' }, grace_period: true });
  expect(
    await queryScalar(
      sql.count_submissions,
      { instance_question_id: exam.instanceQuestionId },
      z.number(),
    ),
  ).toBe(1);
});

for (const committed of [false, true]) {
  test(`retries a frozen answer across deadlines when the previous save ${committed ? 'committed' : 'never arrived'}`, async ({
    page,
    baseURL,
    courseInstance,
    student,
  }) => {
    const exam = await setupExam(student, courseInstance.id);
    await page.clock.install({ time: start });
    await setDate(page, baseURL, start, 'Public');
    await page.goto(exam.questionUrl);
    const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
    await answer.fill('17');
    await setDate(page, baseURL, afterDeadline(1_000), 'Public');
    const statusUrl = '**/trpc/examGrace.status?*';
    const firstStatus = page.waitForResponse(statusUrl);
    await page.clock.fastForward(61_000);
    expect((await firstStatus).ok()).toBe(true);
    const modal = page.getByRole('dialog', { name: 'Time limit expired' });
    await page.route(
      '**/trpc/examGrace.save',
      async (route) => {
        if (committed) expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      },
      { times: 1 },
    );
    const beginUrl = '**/trpc/examGrace.beginSave';
    const firstAdmission = page.waitForRequest(beginUrl);
    await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
    const first = (await firstAdmission).postDataJSON() as { json: { saveId: string } };
    const retry = modal.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeEnabled();
    await answer.evaluate((input: HTMLInputElement) => {
      input.value = '99';
    });

    await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(64_000));
    await setDate(page, baseURL, afterDeadline(62_000), 'Public');
    // The new grant is issued before the extension ends; its status arrives during grace.
    await page.route(
      statusUrl,
      async (route) => {
        await setDate(page, baseURL, afterDeadline(65_000), 'Public');
        await route.continue();
      },
      { times: 1 },
    );
    const nextStatus = page.waitForResponse(statusUrl);
    await page.clock.fastForward(61_000);
    expect((await nextStatus).ok()).toBe(true);
    const nextAdmission = page.waitForRequest(beginUrl);
    await retry.click();
    const next = (await nextAdmission).postDataJSON() as {
      json: { saveId: string; previousSaveId: string };
    };
    expect(next.json.previousSaveId).toBe(first.json.saveId);
    expect(next.json.saveId).not.toBe(first.json.saveId);
    await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
    const params = { instance_question_id: exam.instanceQuestionId };
    expect(await queryScalar(sql.count_submissions, params, z.number())).toBe(1);
    expect(await queryRow(sql.select_latest_submission, params, SubmissionSchema)).toMatchObject({
      raw_submitted_answer: { c: '17' },
      grace_period: true,
    });
  });
}

test('keeps Save available while the server still reports time to choose', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');

  const statusUrl = '**/trpc/examGrace.status?*';
  await page.route(
    statusUrl,
    async (route) => {
      await page.clock.fastForward(6_000);
      await route.continue();
    },
    { times: 1 },
  );
  await setDate(page, baseURL, afterDeadline(25_000), 'Public');
  const initialStatus = page.waitForResponse(statusUrl);
  await page.clock.fastForward(61_000);
  expect((await initialStatus).ok()).toBe(true);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  const remaining = modal.getByRole('timer', { name: 'Saving time remaining' });
  await expect(remaining).toHaveText(/^[45] seconds$/);
  const checkedAgain = page.waitForResponse(statusUrl);
  await page.clock.fastForward(6_000);
  expect((await checkedAgain).ok()).toBe(true);
  await expect(remaining).toHaveText(/^[45] seconds$/);
  await page.clock.fastForward(2_000);
  await expect(remaining).toHaveText(/^[23] seconds$/);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '17' }, grace_period: true });
});

test('does not restart the save countdown when a grace response arrives after its cutoff', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  const statusUrl = '**/trpc/examGrace.status?*';
  const initialStatus = page.waitForResponse(statusUrl);
  await page.clock.fastForward(61_000);
  expect((await initialStatus).ok()).toBe(true);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal.getByRole('button', { name: 'Save answers' })).toBeEnabled();

  await setDate(page, baseURL, afterDeadline(25_000), 'Public');
  await page.route(
    statusUrl,
    async (route) => {
      const response = await route.fetch();
      await setDate(page, baseURL, afterDeadline(31_000), 'Public');
      await page.clock.fastForward(6_000);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.clock.fastForward(30_000);
  await expect(modal.getByRole('button', { name: 'Check again' })).toBeEnabled();
  await expect(modal.getByRole('button', { name: 'Save answers' })).toBeHidden();
  await modal.getByRole('button', { name: 'Check again' }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
});

test('keeps the question editable after a deadline extension', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');
  // A conservative local timer can reach zero before the server deadline.
  await setDate(page, baseURL, afterDeadline(-8_000), 'Public');
  const earlyCheck = page.waitForResponse('**/trpc/examGrace.context?*');
  await page.clock.fastForward(61_000);
  expect((await earlyCheck).ok()).toBe(true);
  await expect(page.getByText(/Time remaining:\s*[78] sec/)).toBeVisible();
  await answer.fill('19');
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(60_000));
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  const contextRefresh = page.waitForResponse('**/trpc/examGrace.context?*');
  await page.clock.fastForward(9_000);
  expect((await contextRefresh).ok()).toBe(true);
  await expect(page.getByText(/Time remaining:\s*[1-9]\d* sec/)).toBeVisible();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(page.getByRole('dialog', { name: 'Time limit expired' })).not.toBeVisible();
  await expect(answer).toHaveValue('19');
  await answer.fill('23');

  await setDate(page, baseURL, afterDeadline(61_000), 'Public');
  await page.clock.fastForward(60_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '23' }, grace_period: true });
});

test('freezes the answer at the sampled deadline after a delayed page and timer response', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, { timeLimitMin: 2 });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(65_000));
  await page.route(
    '**/examGraceClient-*.js',
    async (route) => {
      await page.clock.fastForward(8_000);
      await route.continue();
    },
    { times: 1 },
  );
  await page.goto(exam.questionUrl);
  await expect(page.getByText('Time remaining: 1 min')).toBeVisible();
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(18_000));
  await setDate(page, baseURL, afterDeadline(8_000), 'Public');
  await page.route(
    '**/time_remaining',
    async (route) => {
      const response = await route.fetch();
      await page.clock.fastForward(8_000);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.clock.fastForward(60_000);
  await expect(page.getByText(/Time remaining:\s*[12] sec/)).toBeVisible();

  await setDate(page, baseURL, afterDeadline(19_000), 'Public');
  await page.clock.fastForward(3_000);
  await expect(page.getByRole('dialog', { name: 'Time limit expired' })).toBeVisible();
  await page.keyboard.type('99');
  await expect(answer).toHaveValue('17');
});

test('ignores an earlier timer poll that arrives after an extended deadline and grant', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, { timeLimitMin: 3 });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');

  const sampled = withResolvers<undefined>();
  const release = withResolvers<undefined>();
  await page.route(
    '**/time_remaining',
    async (route) => {
      const response = await route.fetch();
      sampled.resolve(undefined);
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await setDate(page, baseURL, deadline, 'Public');
  await page.clock.fastForward(60_000);
  await sampled.promise;

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(240_000));
  await setDate(page, baseURL, afterDeadline(60_000), 'Public');
  await page.clock.fastForward(60_000);
  await expect(page.getByText(/Time remaining:\s*[23] min/)).toBeVisible();
  const oldResponse = page.waitForResponse('**/time_remaining');
  release.resolve(undefined);
  await oldResponse;

  // No subsequent refresh can replace a stale grant before the student tries to save.
  await page.route('**/trpc/examGrace.context?*', (route) => route.abort());
  await page.route('**/time_remaining', (route) => route.abort());
  await setDate(page, baseURL, afterDeadline(121_000), 'Public');
  await page.clock.fastForward(61_000);
  await answer.fill('23');
  await setDate(page, baseURL, afterDeadline(241_000), 'Public');
  await page.clock.fastForward(120_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
});

test('saves at a short extended deadline when a separate grant refresh is unavailable', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, { timeLimitMin: 2 });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');

  const extended = afterDeadline(80_000);
  await setExamDeadline(exam.assessmentInstanceId, student, extended);
  await setDate(page, baseURL, afterDeadline(50_000), 'Public');
  let expired = false;
  await page.route('**/trpc/examGrace.context?*', (route) =>
    expired ? route.continue() : route.abort(),
  );
  const update = page.waitForResponse('**/time_remaining');
  await page.clock.fastForward(60_000);
  expect(await (await update).json()).toMatchObject({
    examGrace: { deadline: extended.toISOString(), canSave: true },
  });

  expired = true;
  await setDate(page, baseURL, afterDeadline(81_000), 'Public');
  await page.clock.fastForward(31_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '17' }, grace_period: true });
});

test('keeps a confirmed extension when the next context refresh fails', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, { timeLimitMin: 2 });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(70_000));
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');

  // The old countdown still has a short time left when it starts refreshing the grant.
  await page.route('**/time_remaining', (route) =>
    route.fulfill({ json: { serverRemainingMS: 2_000, serverTimeLimitMS: 120_000 } }),
  );
  const contextUrl = '**/trpc/examGrace.context?*';
  await page.route(contextUrl, (route) => route.abort());
  await page.route(
    contextUrl,
    async (route) => {
      await expect(page.locator('.question-container')).toHaveJSProperty('inert', true);
      await route.continue();
    },
    { times: 1 },
  );
  const pendingRefresh = page.waitForRequest(contextUrl);
  await page.clock.fastForward(60_000);
  await pendingRefresh;

  // The local deadline must freeze the question even if the timer endpoint stops responding.
  await page.route('**/time_remaining', async (route) => {
    await expect(page.locator('.question-container')).toHaveJSProperty('inert', true);
    await route.abort();
  });
  const confirmed = page.waitForResponse(contextUrl);
  const followUpFailed = page.waitForEvent('requestfailed', (request) =>
    request.url().includes('/trpc/examGrace.context?'),
  );
  await page.clock.fastForward(3_000);
  expect((await confirmed).ok()).toBe(true);
  await followUpFailed;

  await expect(page.getByText('Time remaining: 1 min')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Time limit expired' })).not.toBeVisible();
  await expect(answer).toHaveValue('17');
  await answer.fill('23');
});

test('restores the draft when time is extended while the student leaves the prompt open', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  const initialStatus = page.waitForResponse('**/trpc/examGrace.status?*');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  expect((await initialStatus).ok()).toBe(true);
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(60_000));
  await setDate(page, baseURL, afterDeadline(31_000), 'Public');
  await page.clock.fastForward(30_000);

  await expect(modal).not.toBeVisible();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(page.getByText(/Time remaining:\s*[1-9]\d* sec/)).toBeVisible();
  await expect(answer).toHaveValue('17');
  await answer.fill('23');
});

test('keeps an extended exam open after an earlier successful save response arrives', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  const saved = withResolvers<undefined>();
  const release = withResolvers<undefined>();
  const saveUrl = '**/trpc/examGrace.save';
  await page.route(
    saveUrl,
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      saved.resolve(undefined);
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await saved.promise;

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(150_000));
  await setDate(page, baseURL, afterDeadline(57_000), 'Public');
  await page.clock.fastForward(56_000);
  await expect(modal.getByRole('button', { name: 'Try again' })).toBeEnabled();
  await setDate(page, baseURL, afterDeadline(63_000), 'Public');
  await page.clock.fastForward(6_000);
  await expect(modal).not.toBeVisible();
  await answer.fill('23');

  const delayedResponse = page.waitForResponse(saveUrl);
  release.resolve(undefined);
  await (await delayedResponse).finished();
  await setDate(page, baseURL, afterDeadline(151_000), 'Public');
  await page.clock.fastForward(88_000);
  await expect(modal).toBeVisible();
  await expect(answer).toHaveValue('23');
});

test('restores an unsaved answer when the student checks again after waking offline', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');

  await setDate(page, baseURL, afterDeadline(31_000), 'Public');
  await page.context().setOffline(true);
  await page.clock.fastForward(91_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  const checkAgain = modal.getByRole('button', { name: 'Check again' });
  await expect(checkAgain).toBeEnabled();
  await page.clock.fastForward(1_000);
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(answer).toHaveValue('17');

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(60_000));
  await page.context().setOffline(false);
  await checkAgain.click();
  await expect(modal).not.toBeVisible();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(answer).toHaveValue('17');
  await answer.fill('23');
});

test('offers to save when the only edit removes a previously submitted file', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, {
    assessmentTid: 'exam25-printingAutomated',
    qid: 'manualGrade/codeUpload',
  });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const chooseFile = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Drop files here or click to upload/ }).click();
  await (
    await chooseFile
  ).setFiles({
    name: 'fib.py',
    mimeType: 'text/x-python',
    buffer: Buffer.from('def fib(n): return 1\n'),
  });
  await expect(page.getByText(/^uploaded at /)).toBeVisible();
  await page.getByRole('button', { name: /^Save(?: only)?$/ }).click();
  await expect(page.getByText('uploaded and submitted', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText('uploaded and submitted', { exact: true })).toBeVisible();
  const fileFieldName = await page
    .locator('form.question-form .pl-file-upload-container input[type="hidden"]')
    .getAttribute('name');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('not uploaded', { exact: true })).toBeVisible();

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission.raw_submitted_answer).toEqual({ [fileFieldName!]: '[]' });
  expect(submission.submitted_answer?._files ?? []).toEqual([]);
  expect(submission.grace_period).toBe(true);
});

test('unloads the workspace editor at expiry and offers the latest saved files on both tabs', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  const exam = await setupExam(student, courseInstance.id, {
    assessmentTid: 'exam23-printing',
    qid: 'workspace',
  });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const workspaceId = await queryScalar(
    sql.select_workspace_id,
    { instance_question_id: exam.instanceQuestionId },
    IdSchema,
  );
  await execute(sql.mark_workspace_running, { workspace_id: workspaceId });
  const workspaceTab = await page.context().newPage();
  const workspaceUrl = `/pl/workspace/${workspaceId}`;
  await workspaceTab.route(`**${workspaceUrl}/container/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<textarea aria-label="Workspace editor"></textarea>',
    }),
  );
  await workspaceTab.goto(workspaceUrl);
  const editor = workspaceTab.frameLocator('iframe[title="Workspace"]').getByRole('textbox');
  await editor.fill('Unsaved editor draft');

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const workspaceModal = workspaceTab.getByRole('dialog', { name: 'Time limit expired' });
  const questionModal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(workspaceTab.getByTitle('Workspace', { exact: true })).toHaveCount(0);
  for (const modal of [questionModal, workspaceModal]) {
    await expect(modal).toContainText('the latest files saved in your workspace');
  }
  await workspaceTab.screenshot({
    path: testInfo.outputPath('expired-workspace-modal.png'),
    animations: 'disabled',
  });

  await page.route('**/trpc/examGrace.save', async (route) => {
    expect(route.request().postDataJSON().json.formData).toBeNull();
    await route.fulfill({ json: { result: { data: { json: { submissionId: '1' } } } } });
  });
  await questionModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  await page.goto(workspaceUrl);
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(page.getByTitle('Workspace', { exact: true })).toHaveCount(0);

  await workspaceTab.route('**/trpc/examGrace.save', async (route) => {
    expect(route.request().postDataJSON().json.formData).toBeNull();
    await route.abort();
  });
  await workspaceModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(workspaceModal.getByRole('alert')).toContainText(
    "couldn't confirm that your workspace files were submitted",
  );
  await expect(workspaceModal.getByRole('button', { name: 'Try again' })).toBeEnabled();
  // Playwright's clock keeps the elapsed test time across the workspace reload.
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(300_000));
  await setDate(page, baseURL, afterDeadline(63_000), 'Public');
  await workspaceTab.clock.fastForward(62_000);
  await expect(workspaceModal).not.toBeVisible();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue('');
});
