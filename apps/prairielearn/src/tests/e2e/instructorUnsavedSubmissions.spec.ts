import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { loadSqlEquiv, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { selectAssessmentByShortName } from '../../models/assessment.js';
import {
  selectOptionalUnsavedSubmission,
  upsertUnsavedSubmission,
} from '../../models/unsaved-submission.js';
import { parseInstanceQuestionId } from '../helperClient.js';
import { getConfiguredUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const test = createTest({
  features: {
    'unsaved-submissions-ui': true,
    'unsaved-submissions-instructor-promotion': true,
  },
});
const sql = loadSqlEquiv(import.meta.url);

test('previews captured files in isolation and promotes an instructor-selected draft', async ({
  page,
  courseInstance,
}) => {
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: 'hw9-internalExternalManual',
  });
  await page.goto(`/pl/course_instance/${courseInstance.id}/assessment/${assessment.id}/`);
  await page.getByRole('link', { name: 'Manual Grading: Fibonacci function, file upload' }).click();
  await expect(
    page.getByRole('button', { name: /Drop files here or click to upload/ }),
  ).toBeVisible();
  const user = await getConfiguredUser();
  const draftKey = {
    instance_question_id: String(parseInstanceQuestionId(page.url())),
    user_id: user.id,
    variant_id: await page.locator('form.question-form input[name="__variant_id"]').inputValue(),
  };
  const fileInputName = (await page.locator('input[name^="_file_upload_"]').getAttribute('name'))!;
  const fileContents = 'def fib(n):\n    return n\n';
  const encodedContents = Buffer.from(fileContents).toString('base64');
  await upsertUnsavedSubmission({
    ...draftKey,
    credit: 75,
    raw_submitted_answer: {
      [fileInputName]: JSON.stringify([{ name: 'fib.py', contents: encodedContents }]),
    },
    uuid: randomUUID(),
  });
  const assessmentInstanceId = await queryScalar(
    sql.select_assessment_instance_id,
    { instance_question_id: draftKey.instance_question_id },
    IdSchema,
  );
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/assessment_instance/${assessmentInstanceId}`,
  );
  await page.getByRole('button', { name: 'View', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Unsaved work' });
  const iframe = page.getByTitle('Unsaved work preview');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-downloads');
  const preview = iframe.contentFrame();
  await expect(preview.getByRole('heading', { name: 'Question', exact: true })).toBeVisible();
  await expect(
    preview.getByRole('heading', { name: 'Captured answer', exact: true }),
  ).toBeVisible();
  await preview.getByText('View captured answer data').click();
  await expect(preview.getByRole('region', { name: 'Captured answer' })).not.toContainText(
    encodedContents,
  );
  const downloading = page.waitForEvent('download');
  await preview.getByRole('link', { name: 'Download fib.py' }).click();
  const download = await downloading;
  expect(await readFile(await download.path(), 'utf8')).toBe(fileContents);
  await expect(dialog.getByRole('button', { name: 'Save and grade', exact: true })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Save and grade', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'View', exact: true })).toHaveCount(0);
  expect(await selectOptionalUnsavedSubmission(draftKey)).toBeNull();
});
