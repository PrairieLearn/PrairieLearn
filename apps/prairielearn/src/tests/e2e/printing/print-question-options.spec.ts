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
    await fs.writeFile(
      assessmentFile,
      JSON.stringify({ ...JSON.parse(original), showQuestionTitles: true }),
    );
    await syncCourse(testCoursePath);
    const assessment = await openPrintPreparation(page, courseInstance.id);
    await preparePreview(page);
    const points = page.getByRole('checkbox', { name: 'Show question points', exact: true });
    const titles = page.getByRole('checkbox', { name: 'Show question titles', exact: true });
    const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
    await expect(points).toBeChecked();
    await expect(titles).toBeChecked();
    await expect(
      frame.getByRole('heading', { name: 'Question 1 (10 points): Add two numbers', exact: true }),
    ).toBeVisible();

    await points.uncheck();
    await expect(points).toBeEnabled();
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
    const hiddenZip = await JSZip.loadAsync(await fs.readFile((await hiddenDownload.path())));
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
      frame.getByRole('heading', { name: 'Question 1 (10 points): Add two numbers', exact: true }),
    ).toBeVisible();
    const shownDownload = await downloadPreparedFile(
      page,
      () => chooseDownload(page, 'Download Form A1 answer key Word (.docx)'),
      'docx',
    );
    const shownZip = await JSZip.loadAsync(await fs.readFile((await shownDownload.path())));
    const shownWord = load(await shownZip.file('word/document.xml')!.async('string'), {
      xml: true,
    });
    expect(
      shownWord('w\\:p')
        .toArray()
        .map((p) => shownWord(p).find('w\\:t').text()),
    ).toContain('Question 1 (10 points): Add two numbers');
  } finally {
    await fs.writeFile(assessmentFile, original);
    await syncCourse(testCoursePath);
  }
});
