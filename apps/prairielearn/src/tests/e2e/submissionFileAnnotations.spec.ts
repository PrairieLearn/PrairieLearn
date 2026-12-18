import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Locator, Page } from '@playwright/test';

import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import type { CourseInstance } from '../../lib/db-types.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { getOrCreateUser } from '../utils/auth.js';

import { test as base, expect } from './fixtures.js';

const worksheetFile = fileURLToPath(
  new URL('../testSubmissionFiles/worksheet.docx', import.meta.url),
);
const gradeButton = { name: 'Grade', exact: true };

async function signInStudent(
  page: Page,
  baseURL: string,
  courseInstance: CourseInstance,
  name: string,
) {
  const uid = `file-annotations-${name}@example.com`;
  const uin = `file-annotations-${name}`;
  const user = await getOrCreateUser({ name, uid, uin });
  await ensureUncheckedEnrollment({
    userId: user.id,
    courseInstance,
    authzData: dangerousFullSystemAuthz(),
    requiredRole: ['System'],
    actionDetail: 'implicit_joined',
  });
  await page
    .context()
    .addCookies([{ name: 'pl2_disable_auto_authn', value: 'true', url: baseURL }]);
  await page.goto('/pl/login');
  await page.getByLabel('UID', { exact: true }).fill(uid);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('UIN', { exact: true }).fill(uin);
  await page.getByRole('button', { name: 'Dev Mode Login' }).click();
  await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
}

const test = base.extend<{ student: Page }>({
  student: async ({ browser, baseURL, courseInstance }, use, testInfo) => {
    const student = await browser.newPage({ baseURL });
    await signInStudent(student, baseURL, courseInstance, testInfo.testId);
    await use(student);
    await student.close();
  },
});

async function uploadFiles(
  student: Page,
  files: Parameters<Locator['setInputFiles']>[0],
  lastFile: RegExp,
) {
  const chooser = student.waitForEvent('filechooser');
  await student.getByRole('button', { name: /drop files here/i }).click();
  await (await chooser).setFiles(files);
  await expect(student.locator('input[name^="_file_upload"]')).toHaveValue(lastFile);
  await student.getByRole('button', { name: /^Save( only)?$/ }).click();
}

async function submitWorksheet(student: Page, graph?: string) {
  await student.getByRole('link', { name: 'Annotated answers' }).click();
  await student.getByRole('link', { name: 'Word worksheet' }).click();
  await uploadFiles(
    student,
    graph ? [worksheetFile, graph] : worksheetFile,
    graph ? /graph\.png/ : /worksheet\.docx/,
  );
}

async function openForGrading(
  student: Page,
  grader: Page,
  courseInstance: CourseInstance,
  assessmentTid = 'hw21-annotatedAnswers',
) {
  const instanceQuestionId = basename(new URL(student.url()).pathname);
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: assessmentTid,
  });
  await grader.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessment.id}/manual_grading/instance_question/${instanceQuestionId}`,
  );
}

test('saves a manual grade across reloads and navigation without file annotation', async ({
  student,
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('manual-grading-drafts');
  await submitWorksheet(student);
  await openForGrading(student, page, courseInstance);
  const gradingUrl = page.url();
  const points = page.getByRole('spinbutton', { name: 'Manual points' });
  const feedback = page.getByRole('textbox', { name: /Feedback/ });
  const grade = page.getByRole('button', gradeButton);
  const status = page.getByRole('status', { name: 'Grading status' });
  await expect(status).toContainText('Ungraded');
  const firstNote = 'Check the sign in the second step.';
  await points.fill('2.5');
  await feedback.fill(firstNote);
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(points).toHaveValue('2.5');
  await expect(feedback).toHaveValue(firstNote);

  await expect(status).toContainText('Pending changes');
  const otherTab = await page.context().newPage();
  await otherTab.goto(gradingUrl);
  const otherFeedback = otherTab.getByRole('textbox', { name: /Feedback/ });
  await expect(otherFeedback).toHaveValue(firstNote);
  const revisedNote = 'Check the signs in steps two and three.';
  await feedback.fill(revisedNote);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page).not.toHaveURL(gradingUrl);
  await otherFeedback.fill('A competing edit');
  await expect(otherTab.getByRole('alert').filter({ hasText: /Reload to review/i })).toBeVisible();
  await page.goto(gradingUrl);
  await expect(points).toHaveValue('2.5');
  await expect(feedback).toHaveValue(revisedNote);

  await student.reload();
  await expect(student.getByText(revisedNote)).toHaveCount(0);
  await grade.click();
  await expect(page).not.toHaveURL(gradingUrl);
  await student.reload();
  await expect(student.getByText(revisedNote)).toBeVisible();
  await page.goto(gradingUrl);
  await expect(status).toContainText('Graded');
  await expect(grade).toBeDisabled();
  await feedback.fill('Private draft');
  await points.fill('1');
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  await expect(status).toContainText('Pending changes');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(status).toContainText('Graded');
  await expect(feedback).toHaveValue(revisedNote);
  await expect(points).toHaveValue('2.5');
});
