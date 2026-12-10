import type { Page, Request, Route, TestInfo } from '@playwright/test';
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
import { SUBMISSION_GRACE_SERVER_DURATION_MS } from '../../lib/client/submission-grace.js';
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

const graceStatusUrl = '**/time_remaining?grace=1';

function isGraceAction(request: Request, action: 'save' | 'finish') {
  return (
    request.method() === 'POST' &&
    /\/grace\/?$/.test(new URL(request.url()).pathname) &&
    request.postDataJSON().__action === action
  );
}

async function routeGraceAction(
  page: Page,
  action: 'save' | 'finish',
  handle: (route: Route) => Promise<void>,
) {
  let intercepted = false;
  await page.route(/\/grace\/?$/, async (route) => {
    if (intercepted || !isGraceAction(route.request(), action)) return route.fallback();
    intercepted = true;
    await handle(route);
  });
}

function studentIdentity(testInfo: TestInfo) {
  const identifier = `submission-grace-${testInfo.testId}-${testInfo.retry}`;
  return {
    uid: `${identifier}@example.com`,
    name: 'Submission Grace Student',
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
      features: { 'submission-grace-period': true },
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
      const freshTab = await page.context().newPage();
      await freshTab.goto(exam.overviewUrl);
      await expect(freshTab).toHaveURL(`${exam.overviewUrl}/grace`);
      await expect(freshTab.getByRole('timer', { name: 'Saving time remaining' })).toHaveText(
        /^[1-9]\d* seconds$/,
      );
      await freshTab.screenshot({
        path: testInfo.outputPath('prairietest-saving-overview.png'),
        animations: 'disabled',
      });
      await freshTab.close();
      const submission = await queryRow(
        sql.select_latest_submission,
        { instance_question_id: exam.instanceQuestionId },
        SubmissionSchema,
      );
      expect(submission.raw_submitted_answer).toEqual({ c: '17' });

      await setDate(page, baseURL, afterDeadline(31_000), 'Public');
      await page.clock.fastForward(30_000);
      await expect(page.getByRole('heading', { name: 'Exam unavailable' })).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath('prairietest-expired-overview.png'),
        animations: 'disabled',
      });

      await execute(sql.add_makeup_reservation, {
        user_id: student.id,
        access_start: afterDeadline(60_000),
        access_end: afterDeadline(120_000),
      });
      await setDate(page, baseURL, afterDeadline(61_000), 'Exam');
      await page.reload();
      await expect(
        page.getByRole('heading', { name: /Exam for automatic test suite/ }),
      ).toBeVisible();
      await expect(page).toHaveURL(exam.overviewUrl);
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

test('returns to the ordinary overview if the deadline is extended just before Finish', async ({
  page,
  baseURL,
  courseInstance,
  student,
}) => {
  const exam = await setupExam(student, courseInstance.id);
  await setDate(
    page,
    baseURL,
    afterDeadline(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000),
    'Public',
  );
  await routeGraceAction(page, 'finish', async (route) => {
    await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(120_000));
    await route.continue();
  });
  await page.goto(`${exam.overviewUrl}/grace/`);
  await expect(page).toHaveURL(exam.overviewUrl);
  expect((await selectAssessmentInstanceById(exam.assessmentInstanceId)).open).toBe(true);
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
  ) as { data: { point: unknown[] } };
  expect(saved.data.point).toHaveLength(1);
});

test('retries the same frozen answer after the decision window when its successful response stalls', async ({
  page,
  baseURL,
  courseInstance,
  student,
}, testInfo) => {
  const exam = await setupExam(student, courseInstance.id);
  await page.clock.install({ time: start });
  await setDate(page, baseURL, start, 'Public');
  await page.goto(exam.questionUrl);
  const answer = page.getByPlaceholder('number (3 sig figs)', { exact: true });
  await answer.fill('17');
  await setDate(page, baseURL, afterDeadline(28_000), 'Public');
  await page.clock.fastForward(88_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal).toBeVisible();
  const firstRequest = withResolvers<Request>();
  await routeGraceAction(page, 'save', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    // The server has saved the answer, but the student never receives its response.
    firstRequest.resolve(route.request());
  });
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  const { saveId, formData } = (await firstRequest.promise).postDataJSON() as {
    saveId: string;
    formData: string;
  };
  expect(JSON.parse(formData)).toMatchObject({ c: '17' });
  await setDate(page, baseURL, afterDeadline(57_000), 'Public');
  await page.clock.fastForward(29_000);
  await expect(modal.getByRole('alert')).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('save-retry-error-modal.png'),
    animations: 'disabled',
  });

  // An element may update its DOM while the student is waiting to retry.
  await answer.evaluate((input: HTMLInputElement) => {
    input.value = '99';
  });
  const retriedSaveRequest = page.waitForRequest((request) => isGraceAction(request, 'save'));
  await modal.getByRole('button', { name: 'Try again', exact: true }).click();
  expect((await retriedSaveRequest).postDataJSON()).toMatchObject({ saveId, formData });
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  expect(
    await queryScalar(
      sql.count_submissions,
      { instance_question_id: exam.instanceQuestionId },
      z.number(),
    ),
  ).toBe(1);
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
  const initialStatus = page.waitForResponse(graceStatusUrl);
  await page.clock.fastForward(61_000);
  expect((await initialStatus).ok()).toBe(true);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(modal.getByRole('button', { name: 'Save answers' })).toBeEnabled();

  await setDate(page, baseURL, afterDeadline(25_000), 'Public');
  await page.route(
    graceStatusUrl,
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

test('keeps the draft editable when the proctor removes the time limit', async ({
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

  await setExamDeadline(exam.assessmentInstanceId, student, null);
  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  await expect(page.getByText('Time remaining:')).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Time limit expired' })).toBeHidden();
  await expect(answer).toHaveValue('17');
  await answer.fill('23');
});

test('freezes the answer at the deadline even when a timer update arrives late', async ({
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

  // The poll reports 30 seconds left, but only five remain when the response arrives.
  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(30_000));
  await setDate(page, baseURL, deadline, 'Public');
  await page.route(
    '**/time_remaining',
    async (route) => {
      const response = await route.fetch();
      await page.clock.fastForward(25_000);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.clock.fastForward(60_000);
  await expect(page.getByText(/Time remaining:\s*[1-9] sec/)).toBeVisible();

  await setDate(page, baseURL, afterDeadline(31_000), 'Public');
  await page.clock.fastForward(6_000);
  await expect(page.getByRole('dialog', { name: 'Time limit expired' })).toBeVisible();
  await page.keyboard.type('99');
  await expect(answer).toHaveValue('17');
});

test('saves the edited draft at the new deadline after an extension restores it', async ({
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
  const initialStatus = page.waitForResponse(graceStatusUrl);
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

  await setDate(page, baseURL, afterDeadline(61_000), 'Public');
  await page.clock.fastForward(30_000);
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission.raw_submitted_answer).toEqual({ c: '23' });
});

test('restores an unsaved answer when an offline tab confirms the time limit was removed', async ({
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

  await expect(page.locator('.question-container')).toHaveJSProperty('inert', true);
  await setExamDeadline(exam.assessmentInstanceId, student, null);
  await page.context().setOffline(false);
  await checkAgain.click();
  await expect(modal).not.toBeVisible();
  await expect(page.getByText('Time remaining:')).toBeHidden();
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
  await page.getByRole('button', { name: 'Delete', exact: true }).click();

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const modal = page.getByRole('dialog', { name: 'Time limit expired' });
  await modal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  const submission = await queryRow(
    sql.select_latest_submission,
    { instance_question_id: exam.instanceQuestionId },
    SubmissionSchema,
  );
  expect(submission.submitted_answer?._files ?? []).toEqual([]);
  expect(submission.grace_period_save_uuid).not.toBeNull();
});

test('unloads the workspace editor at expiry and offers the latest saved files on both tabs', async ({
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
  await execute(sql.mark_workspace_running, { instance_question_id: exam.instanceQuestionId });
  await page
    .context()
    .route('**/workspace/*/container/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<textarea aria-label="Workspace editor"></textarea>',
      }),
    );
  const openedWorkspace = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open workspace' }).click();
  const workspaceTab = await openedWorkspace;
  const editor = workspaceTab.frameLocator('iframe[title="Workspace"]').getByRole('textbox');
  await expect(editor).toBeVisible();
  const workspaceUrl = workspaceTab.url();

  await setDate(page, baseURL, afterDeadline(1_000), 'Public');
  await page.clock.fastForward(61_000);
  const workspaceModal = workspaceTab.getByRole('dialog', { name: 'Time limit expired' });
  const questionModal = page.getByRole('dialog', { name: 'Time limit expired' });
  await expect(workspaceTab.getByTitle('Workspace', { exact: true })).toHaveCount(0);
  for (const modal of [questionModal, workspaceModal]) {
    await expect(modal).toContainText('the latest files saved in your workspace');
    await expect(modal.getByRole('button', { name: 'Save answers' })).toBeEnabled();
  }

  await routeGraceAction(page, 'save', async (route) => {
    expect(route.request().postDataJSON().formData).toBe('null');
    await route.fulfill({ json: { submissionId: '1' } });
  });
  await questionModal.getByRole('button', { name: 'Save answers', exact: true }).click();
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  await page.goto(workspaceUrl);
  await expect(page).toHaveURL(`${exam.overviewUrl}/grace`);
  await expect(page.getByTitle('Workspace', { exact: true })).toHaveCount(0);

  await setExamDeadline(exam.assessmentInstanceId, student, afterDeadline(300_000));
  await setDate(page, baseURL, afterDeadline(31_000), 'Public');
  await workspaceTab.clock.fastForward(30_000);
  await expect(editor).toBeVisible();
});
