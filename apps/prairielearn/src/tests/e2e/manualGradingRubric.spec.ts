import type { Locator, Page } from '@playwright/test';

import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import { selectAssessmentByShortName } from '../../models/assessment.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { getOrCreateUser } from '../utils/auth.js';

import { expect, test } from './fixtures.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const STUDENT = { uid: 'e2e_rubric_student@test.com', name: 'E2E Rubric Student', uin: 'E2E001' };

let assessmentId: string;

async function addRubricItem(page: Page, rubricTable: Locator): Promise<Locator> {
  const rubricRows = rubricTable
    .locator('tr')
    .filter({ has: page.getByRole('spinbutton', { name: 'Points' }) });
  const previousRowCount = await rubricRows.count();

  await expect(async () => {
    if ((await rubricRows.count()) === previousRowCount + 1) return;

    await page.getByRole('button', { name: 'Add item', exact: true }).click();
    await expect(rubricRows).toHaveCount(previousRowCount + 1, { timeout: 2000 });
  }).toPass({ timeout: 10000 });

  return rubricRows.nth(previousRowCount);
}

test.describe('Manual grading rubric submission panel update', () => {
  test.setTimeout(60000);

  test.beforeAll(async ({ courseInstance }) => {
    const student = await getOrCreateUser(STUDENT);

    await ensureUncheckedEnrollment({
      userId: student.id,
      courseInstance,
      authzData: dangerousFullSystemAuthz(),
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });

    const assessment = await selectAssessmentByShortName({
      short_name: 'hw9-internalExternalManual',
      course_instance_id: courseInstance.id,
    });
    assessmentId = assessment.id;
  });

  test('submission panel updates after rubric settings change', async ({
    page,
    baseURL,
    courseInstance,
  }) => {
    await page.context().addCookies([
      { name: 'pl2_requested_uid', value: STUDENT.uid, url: baseURL },
      { name: 'pl2_requested_data_changed', value: 'true', url: baseURL },
    ]);

    await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
    await page.getByRole('link', { name: 'Homework for Internal, External, Manual' }).click();
    await page
      .getByRole('link', { name: 'Manual Grading: Fibonacci function, file upload' })
      .click();

    // Submit file via direct POST to bypass the Dropzone UI.
    const csrfToken = await page.locator('form input[name="__csrf_token"]').first().inputValue();
    const variantId = await page.locator('form input[name="__variant_id"]').first().inputValue();
    const fileUploadName = await page
      .locator('input[name^="_file_upload"]')
      .first()
      .getAttribute('name');
    await page.request.post(page.url(), {
      form: {
        __csrf_token: csrfToken,
        __variant_id: variantId,
        __action: 'save',
        [fileUploadName!]: JSON.stringify([
          { name: 'fib.py', contents: Buffer.from('def fib(n): return n').toString('base64') },
        ]),
      },
    });

    await page.reload();
    await expect(page.locator('[data-testid="submission-status"] .badge').first()).toContainText(
      'waiting for grading',
    );

    await page.context().clearCookies();

    const iqId = await sqldb.queryScalar(
      sql.select_instance_question_for_manual_grading,
      { assessment_id: assessmentId, qid: 'manualGrade/codeUpload' },
      IdSchema,
    );

    const manualGradingIQUrl = `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessmentId}/manual_grading/instance_question/${iqId}`;
    await page.goto(manualGradingIQUrl);

    await expect(page.locator('[data-testid="submission-status"] .badge').first()).toContainText(
      'waiting for grading',
    );
    await expect(page.locator('[data-testid^="rubric-item-container-"]')).toHaveCount(0);

    // Set up a rubric and grade the submission. The editor stays hidden until it's opened.
    await expect(page.locator('#rubric-editor')).toBeHidden();
    await page
      .locator('.js-main-grading-panel')
      .getByRole('button', { name: 'Create rubric' })
      .click();
    await expect(page.locator('#rubric-setting')).toBeVisible();

    const rubricTable = page.locator('#rubric-editor table[aria-label="Rubric items"] tbody');
    const firstRow = await addRubricItem(page, rubricTable);
    await firstRow.getByRole('spinbutton', { name: 'Points' }).fill('6');
    await firstRow
      .getByRole('textbox', { name: 'Description' })
      .fill('Full credit for correct solution');

    // The grading sidebar is hidden while the rubric editor is open, to give the editor room.
    await expect(page.locator('.instance-question-manual-grading-sidebar')).toBeHidden();

    // Saving closes the editor and returns to grading.
    await page.locator('#rubric-setting').getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#rubric-editor')).toBeHidden({ timeout: 10000 });
    await expect(
      page.locator('.js-main-grading-panel .js-selectable-rubric-item').first(),
    ).toBeVisible();

    await page.locator('.js-selectable-rubric-item').first().check();
    await page.locator('form[name="manual-grading-form"] textarea').fill('Good work on this!');
    // Use #grade-button — there's also a hidden group-grading button.
    await page.locator('#grade-button').click();

    // After grading, PL redirects to the next IQ to grade. Navigate back.
    await page.waitForLoadState('load');
    await page.goto(manualGradingIQUrl);
    await expect(page.locator('[data-testid="submission-status"] .badge').first()).toBeVisible();

    // Set a DOM marker to verify no full page reload occurs after saving rubric settings.
    await page.evaluate(() => {
      document.body.setAttribute('data-e2e-no-reload', 'true');
    });

    await page
      .locator('.js-main-grading-panel')
      .getByRole('button', { name: 'Edit rubric' })
      .click();
    await expect(page.locator('#rubric-setting')).toBeVisible();

    const newRow = await addRubricItem(page, rubricTable);
    await newRow.getByRole('spinbutton', { name: 'Points' }).fill('3');
    await newRow.getByRole('textbox', { name: 'Description' }).fill('Partial credit');

    await page.locator('#rubric-setting').getByRole('button', { name: 'Save' }).click();

    await expect(page.locator('.js-main-grading-panel .js-selectable-rubric-item')).toHaveCount(2, {
      timeout: 10000,
    });
    await expect(page.locator('body[data-e2e-no-reload="true"]')).toBeVisible();

    // The submission panel should have been replaced via AJAX with updated rubric feedback.
    await expect(
      page
        .locator('[data-testid="submission-with-feedback"] [data-testid^="rubric-item-container-"]')
        .first(),
    ).toBeVisible({ timeout: 5000 });
    await expect(
      page
        .locator('[data-testid="submission-with-feedback"] [data-testid="rubric-item-points"]')
        .first(),
    ).toBeVisible();
    await expect(
      page
        .locator('[data-testid="submission-with-feedback"] [data-testid="rubric-item-description"]')
        .first(),
    ).toBeVisible();
  });

  test('importing a rubric with an invalid structure keeps the current draft', async ({
    page,
    courseInstance,
  }) => {
    const assessmentQuestionId = await sqldb.queryScalar(
      sql.select_assessment_question,
      { assessment_id: assessmentId, qid: 'manualGrade/codeUpload' },
      IdSchema,
    );
    await page.goto(
      `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessmentId}/manual_grading/assessment_question/${assessmentQuestionId}`,
    );
    await page.locator('[data-bs-target="#rubric-setting"]').click();

    const rubricTable = page.locator('#rubric-editor table[aria-label="Rubric items"] tbody');
    const draftRow = await addRubricItem(page, rubricTable);
    await draftRow.getByRole('textbox', { name: 'Description' }).fill('Unsaved draft item');
    const rowCount = await rubricTable.locator('tr[data-rubric-key]').count();

    const row = {
      points: 0,
      explanation: '',
      grader_note: '',
      always_show_to_students: true,
    };
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByLabel('Choose file').setInputFiles({
      name: 'rubric.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          max_extra_points: 0,
          min_points: 0,
          replace_auto_points: false,
          starting_points: 0,
          max_points: null,
          max_manual_points: null,
          max_auto_points: null,
          rubric_items: [
            { ...row, order: 0, description: 'Indented item', depth: 1 },
            { ...row, order: 1, description: 'Group', depth: 0, is_group: true },
          ],
        }),
      ),
    });
    await page.getByRole('button', { name: 'Upload file' }).click();

    await expect(page.getByRole('dialog').getByRole('alert')).toContainText(
      'Only groups can contain items',
    );
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(rubricTable.locator('tr[data-rubric-key]')).toHaveCount(rowCount);
    await expect(draftRow.getByRole('textbox', { name: 'Description' })).toHaveValue(
      'Unsaved draft item',
    );
  });
});
