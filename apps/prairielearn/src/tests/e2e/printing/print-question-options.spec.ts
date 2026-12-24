import fs from 'node:fs/promises';

import { load } from 'cheerio';
import JSZip from 'jszip';

import { selectOptionalPrintForm } from '../../../models/print-form.js';
import { syncCourse } from '../../helperCourse.js';
import { expect } from '../fixtures.js';

import {
  ACTIVE_PREVIEW_FRAME_SELECTOR,
  chooseDownload,
  clearPrintPreparationState,
  downloadMenu,
  downloadPreparedFile,
  openPrintPreparation,
  preparePreview,
  test,
} from './print-preparation-utils.js';
import { createPrintableForm, savePrintSettings } from './utils.js';

test('restores the assessment title setting when switching to an older print form', async ({
  page,
  courseInstance,
}) => {
  test.setTimeout(180_000);
  await clearPrintPreparationState(courseInstance.id);
  const shortName = 'hw15-lockpoints';
  const { printForm: hiddenForm } = await createPrintableForm(courseInstance, shortName);
  const { printForm: olderForm } = await createPrintableForm(courseInstance, shortName);
  await savePrintSettings(hiddenForm, { showQuestionTitles: false });
  await savePrintSettings(olderForm, { showQuestionTitles: undefined });

  await openPrintPreparation(page, courseInstance.id, shortName);
  await preparePreview(page);
  const titles = page.getByRole('checkbox', { name: 'Show question titles' });
  const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
  await expect(titles).not.toBeChecked();
  await expect(
    frame.getByRole('heading', { name: 'Question HW15.1 (1 point)', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Form B1', exact: true }).click();
  await expect(titles).toBeChecked();
  await expect(downloadMenu(page)).toBeEnabled({ timeout: 120_000 });
  await expect(
    frame.getByRole('heading', {
      name: 'Question HW15.1 (1 point): Partial credit 1',
      exact: true,
    }),
  ).toBeVisible();
});

test('persists question header choices in previews and Word exports', async ({
  page,
  courseInstance,
  testCoursePath,
}) => {
  test.setTimeout(180_000);
  await clearPrintPreparationState(courseInstance.id);
  const assessmentFile = `${testCoursePath}/courseInstances/Sp15/assessments/exam20-assessmentTools/infoAssessment.json`;
  const original = await fs.readFile(assessmentFile, 'utf8');
  try {
    const assessmentInfo = JSON.parse(original);
    assessmentInfo.showQuestionTitles = true;
    Object.assign(assessmentInfo.zones[0].questions[0], { autoPoints: 0.1, manualPoints: 0.2 });
    await fs.writeFile(assessmentFile, JSON.stringify(assessmentInfo));
    await syncCourse(testCoursePath);
    const assessment = await openPrintPreparation(page, courseInstance.id);
    await preparePreview(page);
    const points = page.getByRole('checkbox', { name: 'Show question points', exact: true });
    const titles = page.getByRole('checkbox', { name: 'Show question titles', exact: true });
    const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
    await expect(points).toBeChecked();
    await expect(titles).toBeChecked();
    await expect(
      frame.getByRole('heading', { name: 'Question 1 (0.3 points): Add two numbers', exact: true }),
    ).toBeVisible();

    await points.uncheck();
    await page.getByRole('button', { name: 'Update preview', exact: true }).click();
    await expect(downloadMenu(page)).toBeEnabled({ timeout: 120_000 });
    await expect(
      frame.getByRole('heading', { name: 'Question 1: Add two numbers', exact: true }),
    ).toBeVisible();

    await titles.uncheck();
    const printFormId = new URL(page.url()).searchParams.get('form')!;
    await expect
      .poll(
        async () =>
          (await selectOptionalPrintForm({ printFormId, assessmentId: assessment.id }))!.settings,
      )
      .toMatchObject({ showQuestionPoints: false, showQuestionTitles: false });
    await page.reload();
    await preparePreview(page);
    await expect(points).not.toBeChecked();
    await expect(titles).not.toBeChecked();
    await expect(frame.getByRole('heading', { name: 'Question 1', exact: true })).toBeVisible();
    const hiddenDownload = await downloadPreparedFile(
      page,
      () => chooseDownload(page, 'Download Form A1 Word (.docx)'),
      'docx',
    );
    const hiddenZip = await JSZip.loadAsync(await fs.readFile(await hiddenDownload.path()));
    const hiddenWord = load(await hiddenZip.file('word/document.xml')!.async('string'), {
      xml: true,
    });
    expect(
      hiddenWord('w\\:p')
        .toArray()
        .map((p) => hiddenWord(p).find('w\\:t').text()),
    ).toContain('Question 1');
    expect(hiddenWord('w\\:t').text()).not.toContain('Add two numbers');

    await points.check();
    await expect(points).toBeEnabled();
    await titles.check();
    await page.getByRole('button', { name: 'Update preview', exact: true }).click();
    await expect(downloadMenu(page)).toBeEnabled({ timeout: 120_000 });
    await expect(
      frame.getByRole('heading', { name: 'Question 1 (0.3 points): Add two numbers', exact: true }),
    ).toBeVisible();
    const shownDownload = await downloadPreparedFile(
      page,
      () => chooseDownload(page, 'Download Form A1 answer key Word (.docx)'),
      'docx',
    );
    const shownZip = await JSZip.loadAsync(await fs.readFile(await shownDownload.path()));
    const shownWord = load(await shownZip.file('word/document.xml')!.async('string'), {
      xml: true,
    });
    expect(
      shownWord('w\\:p')
        .toArray()
        .map((p) => shownWord(p).find('w\\:t').text()),
    ).toContain('Question 1 (0.3 points): Add two numbers');
  } finally {
    await fs.writeFile(assessmentFile, original);
    await syncCourse(testCoursePath);
  }
});
