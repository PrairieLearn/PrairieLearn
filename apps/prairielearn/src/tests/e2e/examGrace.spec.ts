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

import { gradeAssessmentInstance, makeAssessmentInstance } from '../../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import {
  EXAM_GRACE_FINALIZATION_DELAY_MS,
  EXAM_GRACE_SERVER_DURATION_MS,
} from '../../lib/client/exam-grace.js';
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
      const questionLabel = await page
        .getByRole('heading', { name: /^Question /, level: 1 })
        .innerText();
      await answer.fill('17');

      await setDate(page, baseURL, afterDeadline(1_000), 'Public');
      expect((await page.request.get(`${exam.overviewUrl}/time_remaining`)).status()).toBe(403);
      await page.clock.fastForward(61_000);
      const modal = page.getByRole('dialog');
      await expect(modal).toBeVisible();
      await expect(modal.getByText(questionLabel, { exact: true })).toBeVisible();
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
      await expect(page).toHaveURL(exam.questionUrl);
      await expect(modal).toHaveAccessibleName('Answers saved');
      const baseline = await answer.evaluate((input: HTMLInputElement) =>
        new URLSearchParams(input.form!.dataset.originalFormData).get(input.name),
      );
      expect(baseline).toBe('17');
      await expect(answer).toHaveValue('99');
      await expect(modal.getByText('Save the unsaved work in these open tabs:')).not.toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath('saved-answer-confirmation.png'),
        animations: 'disabled',
      });
      await page.goto(`${exam.overviewUrl}/grace`);
      await expect(page.getByRole('heading', { name: 'Time limit expired' })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Global navigation' })).toBeVisible();
      // Leave the request pending until the overview restores Retry.
      await page.route('**/trpc/examGrace.status?*', () => {}, { times: 1 });
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Unable to check your exam' })).toBeVisible({
        timeout: 10_000,
      });
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Time limit expired' })).toBeVisible();
      await page.addInitScript(() => {
        Object.defineProperty(window, 'sessionStorage', {
          get() {
            throw new DOMException('Storage is blocked', 'SecurityError');
          },
        });
      });
      await page.goto(exam.overviewUrl);
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
      await expect(page.getByRole('heading', { name: 'Time limit expired' })).toBeVisible();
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
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await expect(cleanTab).toHaveURL(exam.overviewUrl);
  const cleanModal = cleanTab.getByRole('dialog', { name: 'Time limit expired' });
  await expect(cleanModal).toBeVisible();
  await expect(cleanModal.getByRole('listitem')).toHaveText('Question 1');
  await expect(modal.getByText('Save the unsaved work in these open tabs:')).not.toBeVisible();
  await cleanTab.goto(exam.overviewUrl);
  await expect(cleanTab).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(cleanTab.getByRole('heading', { name: 'Time limit expired' })).toBeVisible();
  await cleanTab.screenshot({
    path: testInfo.outputPath('native-saving-overview.png'),
    animations: 'disabled',
  });
  await modal.getByRole('button', { name: 'Discard answers', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(modal).toHaveAccessibleName('Answers discarded');
  await expect(cleanTab.getByText('Save the unsaved work in these open tabs:')).not.toBeVisible();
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
  await cleanTab.screenshot({
    path: testInfo.outputPath('native-finishing-overview.png'),
    animations: 'disabled',
  });

  await setDate(page, baseURL, afterDeadline(39_000), 'Public');
  const beforeFinalization = cleanTab.waitForResponse('**/trpc/examGrace.status?*');
  await cleanTab.reload();
  const { result } = await (await beforeFinalization).json();
  expect(result.data.json).toMatchObject({
    readyToFinish: false,
    serverEnd: afterDeadline(40_000).toISOString(),
  });
  expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);

  await setDate(page, baseURL, afterDeadline(41_000), 'Public');
  await page.clock.fastForward(2_000);
  await expect
    .poll(async () => (await selectAssessmentInstanceById(exam.assessmentInstanceId)).open)
    .toBe(false);
});

for (const { outcome, deadlineOffset } of [
  { outcome: 'restores ordinary access after an extension', deadlineOffset: 120_000 },
  { outcome: 'restores ordinary access after time limit removal', deadlineOffset: null },
  { outcome: 'shows the new grace window', deadlineOffset: EXAM_GRACE_FINALIZATION_DELAY_MS },
]) {
  test(`${outcome} when the deadline changes just before Finish`, async ({
    page,
    baseURL,
    courseInstance,
    student,
  }) => {
    const exam = await setupExam(student, courseInstance.id);
    await setDate(page, baseURL, afterDeadline(EXAM_GRACE_FINALIZATION_DELAY_MS + 1_000), 'Public');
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
    if (deadlineOffset === EXAM_GRACE_FINALIZATION_DELAY_MS) {
      await expect(page.getByRole('timer', { name: 'Saving time remaining' })).toBeVisible();
      await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
    } else {
      await expect(page).toHaveURL(exam.overviewUrl);
    }
    expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);
  });
}

test('lists only the other question tabs that still have unsaved answers', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  const exam = await setupExam(student, courseInstance.id, {
    assessmentTid: 'exam25-printingAutomated',
  });
  const secondQuestionId = await queryScalar(
    sql.select_instance_question,
    { assessment_instance_id: exam.assessmentInstanceId, qid: 'displayBlockTest' },
    IdSchema,
  );
  const secondQuestionUrl = `/pl/course_instance/${courseInstance.id}/instance_question/${secondQuestionId}`;
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await page.getByPlaceholder('number (3 sig figs)', { exact: true }).fill('17');
  const secondTab = await page.context().newPage();
  await secondTab.goto(secondQuestionUrl);
  await secondTab.getByLabel('String (block):', { exact: true }).fill('second answer');
  const overviewTab = await page.context().newPage();
  await overviewTab.goto(exam.overviewUrl);

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const firstModal = page.getByRole('dialog');
  const secondModal = secondTab.getByRole('dialog');
  const overviewModal = overviewTab.getByRole('dialog');
  await expect(firstModal.getByText('Question 1', { exact: true })).toBeVisible();
  await expect(secondModal.getByText('Question 2', { exact: true })).toBeVisible();
  await expect(firstModal.getByRole('listitem')).toHaveText('Question 2');
  await expect(secondModal.getByRole('listitem')).toHaveText('Question 1');
  await expect(overviewModal.getByRole('listitem')).toHaveText(['Question 1', 'Question 2']);
  await overviewTab.screenshot({
    path: testInfo.outputPath('pending-question-tabs.png'),
    animations: 'disabled',
  });

  await secondModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(secondTab).toHaveURL(secondQuestionUrl);
  await expect(secondModal).toHaveAccessibleName('Answers saved');
  await expect(firstModal.getByText('Save the unsaved work in these open tabs:')).not.toBeVisible();
  await expect(overviewModal.getByRole('listitem')).toHaveText('Question 1');
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: secondQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({
    raw_submitted_answer: { string_block: 'second answer' },
    grace_period: true,
  });

  page.on('dialog', (dialog) => dialog.accept());
  const closed = page.waitForEvent('close');
  await page.close({ runBeforeUnload: true });
  await closed;
  await expect(
    overviewModal.getByText('Save the unsaved work in these open tabs:'),
  ).not.toBeVisible();
  await expect(
    secondModal.getByText('Save the unsaved work in these open tabs:'),
  ).not.toBeVisible();
});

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
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await expect(cleanTab).toHaveURL(exam.questionUrl);
  await expect(
    cleanTab.getByRole('dialog').getByText('There are no unsaved answers on this tab.'),
  ).toBeVisible();
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(modal).toHaveAccessibleName('Answers saved');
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
  const modal = page.getByRole('dialog');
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
  await page.route('**/trpc/examGrace.status?*', (route) => route.abort(), { times: 1 });
  const retryRequest = page.waitForRequest(beginSave);
  await retry.click();
  const retried = (await retryRequest).postDataJSON() as { json: { saveId: string } };
  expect(retried.json.saveId).toBe(first.json.saveId);
  const confirmation = modal.getByText(/Your answers for .+ were saved/);
  await expect(modal).toHaveAccessibleName('Unable to check your exam');
  await expect(confirmation).toBeVisible();
  await modal.getByRole('button', { name: 'Try again' }).click();
  await expect(modal).toHaveAccessibleName('Finishing your exam');
  await expect(confirmation).toBeVisible();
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
  const modal = page.getByRole('dialog');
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
  await expect(page).toHaveURL(`${exam.overviewUrl}?timeLimitExpired=true`);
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
    await expect(page.getByRole('dialog', { name: 'Answers saved' })).toBeVisible();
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
  const modal = page.getByRole('dialog');
  const remaining = modal.getByRole('timer', { name: 'Saving time remaining' });
  await expect(remaining).toHaveText(/^[45] seconds$/);
  const checkedAgain = page.waitForResponse(statusUrl);
  await page.clock.fastForward(6_000);
  expect((await checkedAgain).ok()).toBe(true);
  await expect(remaining).toHaveText(/^[45] seconds$/);
  await page.clock.fastForward(2_000);
  await expect(remaining).toHaveText(/^[23] seconds$/);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(modal).toHaveAccessibleName('Answers saved');
  await expect(page).toHaveURL(exam.questionUrl);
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
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Finishing your exam');
  await expect(page).toHaveURL(exam.questionUrl);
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
  const modal = page.getByRole('dialog');
  await expect(modal).toHaveAccessibleName('Time limit expired');
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(modal).toHaveAccessibleName('Answers saved');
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
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Answers saved');
  await expect(page).toHaveURL(exam.questionUrl);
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
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Answers saved');
  await expect(page).toHaveURL(exam.questionUrl);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '17' }, grace_period: true });
});

for (const closed of [false, true]) {
  test(
    closed
      ? 'keeps the draft frozen if the extended exam was closed'
      : 'keeps a confirmed extension when the next context refresh fails',
    async ({ page, baseURL, courseInstance, student }) => {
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
      await page.route(
        contextUrl,
        async (route) => {
          if (!closed) return await route.abort();
          await gradeAssessmentInstance({
            assessment_instance_id: exam.assessmentInstanceId,
            user_id: student.id,
            authn_user_id: student.id,
            requireOpen: true,
            close: true,
            ignoreGradeRateLimit: true,
            ignoreRealTimeGradingDisabled: true,
            client_fingerprint_id: null,
          });
          await route.continue();
        },
        { times: 1 },
      );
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
      const followUpFailed = closed
        ? page.waitForResponse(
            (response) =>
              response.url().includes('/trpc/examGrace.context?') && response.status() === 403,
          )
        : page.waitForEvent('requestfailed', (request) =>
            request.url().includes('/trpc/examGrace.context?'),
          );
      await page.clock.fastForward(3_000);
      expect((await confirmed).ok()).toBe(true);
      await followUpFailed;

      if (closed) {
        await expect(page.getByRole('dialog')).toBeVisible();
        await expect(page.locator('.question-container')).toHaveJSProperty('inert', true);
        await expect(answer).toHaveValue('17');
        return;
      }
      await expect(page.getByText('Time remaining: 1 min')).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'Time limit expired' })).not.toBeVisible();
      await expect(answer).toHaveValue('17');
      await answer.fill('23');
    },
  );
}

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

test('resumes the current question when a proctor extends time after the expiry prompt', async ({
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
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  expect((await initialStatus).ok()).toBe(true);

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(60_000));
  const rejectedSave = page.waitForResponse('**/trpc/examGrace.beginSave');
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  expect((await rejectedSave).status()).toBe(403);
  await expect(modal).not.toBeVisible();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(answer).toHaveValue('17');
  await answer.fill('23');
  await expect(page.locator('#countdownDisplay')).toHaveText(/^[1-9]\d* sec$/);

  await setDate(page, baseURL, afterDeadline(61_000), 'Public');
  await page.clock.fastForward(60_000);
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(modal).toHaveAccessibleName('Answers saved');
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission).toMatchObject({ raw_submitted_answer: { c: '23' }, grace_period: true });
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
  const cleanTab = await page.context().newPage();
  await cleanTab.goto(exam.questionUrl);
  await expect(cleanTab.getByText('uploaded and submitted', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('not uploaded', { exact: true })).toBeVisible();

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await expect(cleanTab).toHaveURL(exam.questionUrl);
  await expect(
    cleanTab.getByRole('dialog').getByText('There are no unsaved answers on this tab.'),
  ).toBeVisible();
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(modal).toHaveAccessibleName('Answers saved');
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission.raw_submitted_answer).toEqual({ [fileFieldName!]: '[]' });
  expect(submission.submitted_answer?._files ?? []).toEqual([]);
  expect(submission.grace_period).toBe(true);
});

test('retries a rejected workspace submission under the extended deadline', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id, {
    assessmentTid: 'exam23-printing',
    qid: 'workspace',
  });
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  const statusUrl = '**/trpc/examGrace.status?*';
  const firstStatus = page.waitForResponse(statusUrl);
  await page.clock.fastForward(61_000);
  expect((await firstStatus).ok()).toBe(true);

  const beginUrl = '**/trpc/examGrace.beginSave';
  const saveUrl = '**/trpc/examGrace.saveWorkspace';
  const extended = afterDeadline(10_000);
  await page.route(
    saveUrl,
    async (route) => {
      await setExamDeadline(exam.assessmentInstanceId, student, extended);
      await setDate(page, baseURL, afterDeadline(9_000), 'Public');
      await route.continue();
    },
    { times: 1 },
  );
  // Recovery gets the extended grant before time runs out, but receives its status during grace.
  await page.route(
    statusUrl,
    async (route) => {
      await setDate(page, baseURL, afterDeadline(11_000), 'Public');
      await route.continue();
    },
    { times: 1 },
  );
  const modal = page.getByRole('dialog');
  const rejection = page.waitForResponse(saveUrl);
  const recovered = page.waitForResponse(statusUrl);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  const rejected = await rejection;
  expect(rejected.status()).toBe(403);
  const original = rejected.request().postDataJSON() as { json: { saveId: string } };
  expect(await (await recovered).json()).toMatchObject({
    result: { data: { json: { phase: 'grace', deadline: extended.toISOString() } } },
  });

  const workspaceId = await queryScalar(
    sql.select_workspace_id,
    { instance_question_id: exam.instanceQuestionId },
    IdSchema,
  );
  await execute(sql.fail_workspace_snapshot, { workspace_id: workspaceId, deadline: extended });
  const nextAdmission = page.waitForRequest(beginUrl);
  await modal.getByRole('button', { name: 'Try again', exact: true }).click();
  const next = (await nextAdmission).postDataJSON() as { json: { saveId: string } };
  expect(next.json.saveId).not.toBe(original.json.saveId);
  // Only a submission with a valid new admission can reach the capture error.
  await expect(modal.getByRole('alert')).toContainText(
    'Your earlier submissions have not been changed.',
  );
});

test('freezes an expired workspace and offers deadline files from clean tabs', async ({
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
  await workspaceTab.route(`**/workspace/${workspaceId}/container/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<textarea aria-label="Workspace editor"></textarea>',
    }),
  );
  await workspaceTab.goto(`/pl/workspace/${workspaceId}`);
  await workspaceTab
    .frameLocator('iframe[title="Workspace"]')
    .getByRole('textbox', { name: 'Workspace editor' })
    .fill('Final workspace files');

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const questionModal = page.getByRole('dialog');
  const workspaceModal = workspaceTab.getByRole('dialog');
  const prompt = 'Do you want to submit the captured workspace files?';
  await expect(questionModal.getByText(prompt)).toBeVisible();
  await expect(workspaceModal.getByText(prompt)).toBeVisible();
  await expect(workspaceModal).toContainText('Unsaved changes in the editor are not included.');
  await expect(workspaceTab.getByTitle('Workspace', { exact: true })).toBeHidden();
  await expect(workspaceTab.getByTitle('Workspace', { exact: true })).toHaveJSProperty(
    'inert',
    true,
  );
  await workspaceTab.screenshot({
    path: testInfo.outputPath('expired-workspace-modal.png'),
    animations: 'disabled',
  });
  await execute(sql.fail_workspace_snapshot, { workspace_id: workspaceId, deadline });
  await workspaceModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  const captureError =
    'The workspace files could not be captured at the exam deadline. Your earlier submissions have not been changed.';
  await expect(workspaceModal.getByRole('alert')).toHaveText(captureError);
  await expect(
    workspaceModal.getByRole('button', { name: 'Saving unavailable', exact: true }),
  ).toBeDisabled();
  await workspaceTab.screenshot({
    path: testInfo.outputPath('workspace-capture-failed.png'),
    animations: 'disabled',
  });
  await workspaceModal.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(workspaceTab).toHaveURL(`/pl/workspace/${workspaceId}`);
  await expect(
    workspaceTab.getByRole('dialog', { name: 'Workspace files not submitted' }),
  ).toContainText(captureError);

  const workspaceSaveIds: string[] = [];
  await page.route('**/trpc/examGrace.saveWorkspace', async (route) => {
    const input = route.request().postDataJSON() as { json: { saveId: string } };
    workspaceSaveIds.push(input.json.saveId);
    if (workspaceSaveIds.length === 1) {
      await route.abort();
    } else {
      await route.fulfill({ json: { result: { data: { json: { submissionId: '1' } } } } });
    }
  });
  await questionModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(questionModal.getByRole('alert')).toHaveText(
    "We couldn't confirm that your workspace files were submitted. Please try again.",
  );
  await expect(page).toHaveURL(exam.questionUrl);
  await questionModal.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page).toHaveURL(exam.questionUrl);
  await expect(questionModal).toHaveAccessibleName('Answers saved');
  expect(workspaceSaveIds).toHaveLength(2);
  expect(workspaceSaveIds[1]).toBe(workspaceSaveIds[0]);
  await page.goto(`/pl/workspace/${workspaceId}`);
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(page.getByTitle('Workspace', { exact: true })).toHaveCount(0);

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(60_000));
  await workspaceTab.clock.fastForward(2_000);
  await expect(workspaceModal).not.toBeVisible();
  await expect(workspaceTab).toHaveURL(`/pl/workspace/${workspaceId}`);
  await expect(
    workspaceTab.frameLocator('iframe[title="Workspace"]').getByRole('textbox'),
  ).toHaveValue('Final workspace files');
});

for (const scenario of [
  'before submitting files',
  'after submitting files',
  'without graded files',
]) {
  test(`resumes an unsaved workspace editor after a proctor extends the expired exam (${scenario})`, async ({
    page,
    baseURL,
    courseInstance,
    student,
  }, testInfo) => {
    const hasGradedFiles = scenario !== 'without graded files';
    const exam = await setupExam(student, courseInstance.id, {
      assessmentTid: 'exam23-printing',
      qid: hasGradedFiles ? 'workspace' : 'variantAccess',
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
    await page.route(`**/workspace/${workspaceId}/container/**`, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<textarea aria-label="Workspace editor"></textarea>',
      }),
    );
    await page.goto(`/pl/workspace/${workspaceId}`);
    await expect(page.getByText('Save your changes as you work.', { exact: false })).toHaveCount(
      hasGradedFiles ? 1 : 0,
    );
    const workspaceFrame = page.getByTitle('Workspace', { exact: true });
    const editor = page
      .frameLocator('iframe[title="Workspace"]')
      .getByRole('textbox', { name: 'Workspace editor' });
    await editor.fill('Unsaved workspace draft');
    await setDate(page, baseURL, afterDeadline(1_000), 'Public');
    const initialStatus = page.waitForResponse('**/trpc/examGrace.status?*');
    await page.clock.fastForward(61_000);
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    expect((await initialStatus).ok()).toBe(true);
    await expect(workspaceFrame).toBeHidden();
    await expect(workspaceFrame).toHaveJSProperty('inert', true);

    if (scenario === 'after submitting files') {
      await page.route('**/trpc/examGrace.saveWorkspace', (route) =>
        route.fulfill({ json: { result: { data: { json: { submissionId: '1' } } } } }),
      );
      await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
      await expect(modal).toHaveAccessibleName('Answers saved');
      await expect(modal.getByText(/Workspace files for .+ were saved/)).toBeVisible();
    } else if (!hasGradedFiles) {
      await expect(
        modal.getByText('This workspace has no files configured for grading.'),
      ).toBeVisible();
    }
    const extensionMS = hasGradedFiles ? 60_000 : 10_000;
    await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(extensionMS));
    if (scenario === 'before submitting files') {
      const rejectedSave = page.waitForResponse('**/trpc/examGrace.beginSave');
      await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
      expect((await rejectedSave).status()).toBe(403);
    } else {
      await setDate(page, baseURL, afterDeadline(3_000), 'Public');
      await page.clock.fastForward(2_000);
    }
    await expect(modal).not.toBeVisible();
    await expect(page).toHaveURL(`/pl/workspace/${workspaceId}`);
    await expect(workspaceFrame).toBeVisible();
    await expect(workspaceFrame).toHaveJSProperty('inert', false);
    await expect(editor).toHaveValue('Unsaved workspace draft');
    await editor.fill('Continued workspace draft');
    await expect(editor).toHaveValue('Continued workspace draft');
    await expect(page.locator('#countdownDisplay')).toHaveText(/^[1-9]\d* sec$/);
    await page.screenshot({
      path: testInfo.outputPath('workspace-resumed-after-extension.png'),
      animations: 'disabled',
    });

    await setDate(page, baseURL, afterDeadline(extensionMS + 1_000), 'Public');
    await page.clock.fastForward(extensionMS);
    await expect(modal).toBeVisible();
    await expect(workspaceFrame).toBeHidden();
    await expect(workspaceFrame).toHaveJSProperty('inert', true);
  });
}
