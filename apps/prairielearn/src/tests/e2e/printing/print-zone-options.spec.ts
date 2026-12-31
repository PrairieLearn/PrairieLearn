import fs from 'node:fs/promises';
import path from 'node:path';

import { PDFDocument } from 'pdf-lib';
import * as unzipper from 'unzipper';

import { selectOptionalPrintForm } from '../../../models/print-form.js';
import { syncCourse } from '../../helperCourse.js';
import { expect } from '../fixtures.js';

import {
  ACTIVE_PREVIEW_FRAME_SELECTOR,
  chooseDownload,
  clearPrintPreparationState,
  downloadPreparedFile,
  openPrintPreparation,
  preparePreview,
  printFormLabel,
  test,
} from './print-preparation-utils.js';

test('saves zone layout and uses included zones in previews, PDFs, and Word files', async ({
  page,
  courseInstance,
}) => {
  test.setTimeout(180_000);
  await clearPrintPreparationState(courseInstance.id);
  const assessment = await openPrintPreparation(page, courseInstance.id, 'exam18-lockpoints');
  const titles = page.getByRole('checkbox', { name: 'Show zone titles', exact: true });
  const breaks = page.getByRole('checkbox', { name: 'Start each zone on a new page' });
  await expect(titles).toBeEnabled();
  await expect(titles).not.toBeChecked();
  await expect(breaks).not.toBeChecked();
  const printFormId = new URL(page.url()).searchParams.get('form')!;

  await titles.check();
  await expect
    .poll(
      async () =>
        (await selectOptionalPrintForm({ printFormId, assessmentId: assessment.id }))!.settings
          .showZoneTitles,
    )
    .toBe(true);
  await breaks.check();
  await expect
    .poll(
      async () =>
        (await selectOptionalPrintForm({ printFormId, assessmentId: assessment.id }))!.settings
          .pageBreakBetweenZones,
    )
    .toBe(true);
  await page.getByRole('checkbox', { name: 'Include question 1', exact: true }).uncheck();
  await expect
    .poll(
      async () =>
        (await selectOptionalPrintForm({ printFormId, assessmentId: assessment.id }))!.settings
          .excludedQuestions,
    )
    .toEqual(['1']);

  await page.reload();
  await expect(titles).toBeChecked();
  await expect(breaks).toBeChecked();
  await preparePreview(page);
  const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
  await expect(
    frame.getByRole('heading', { name: 'Applied questions', exact: true }),
  ).toBeVisible();
  await expect(
    frame.getByRole('heading', { name: 'Advanced questions', exact: true }),
  ).toBeVisible();
  await expect(
    frame.getByRole('heading', { name: 'Conceptual questions', exact: true }),
  ).toHaveCount(0);
  const zonePages = await frame
    .locator('.pagedjs_page')
    .evaluateAll((pages) =>
      pages.flatMap((sheet, index) => (sheet.querySelector('.printing-zone-title') ? [index] : [])),
    );
  expect(zonePages).toEqual([1, 2]);
  const previewPageCount = await frame.locator('.pagedjs_page').count();

  const label = await printFormLabel(page);
  const pdf = await downloadPreparedFile(page, async () => {
    await chooseDownload(page, `Download Form ${label} (PDF)`);
  });
  expect((await PDFDocument.load(await fs.readFile(await pdf.path()))).getPageCount()).toBe(
    previewPageCount,
  );
  const word = await downloadPreparedFile(
    page,
    async () => {
      await chooseDownload(page, `Download Form ${label} Word (.docx)`);
    },
    'docx',
  );
  const archive = await unzipper.Open.file(await word.path());
  const documentXml = (
    await archive.files.find((file) => file.path === 'word/document.xml')!.buffer()
  ).toString();
  expect(documentXml).toContain('Applied questions');
  expect(documentXml).toContain('Advanced questions');
  expect(documentXml).not.toContain('Conceptual questions');
  expect(documentXml.match(/<w:pageBreakBefore\/>/g)).toHaveLength(2);

  await titles.uncheck();
  await preparePreview(page);
  await expect(frame.locator('.printing-zone-title')).toHaveCount(0);
  const questionPages = await frame
    .locator('.pagedjs_page')
    .evaluateAll((pages) =>
      [
        ...new Set(
          pages.flatMap((sheet) =>
            [...sheet.querySelectorAll<HTMLElement>('.printing-question')].map(
              (question) => question.dataset.questionNumber!,
            ),
          ),
        ),
      ].map((number) =>
        pages.findIndex((sheet) =>
          [...sheet.querySelectorAll<HTMLElement>('.printing-question')].some(
            (question) => question.dataset.questionNumber === number,
          ),
        ),
      ),
    );
  expect(questionPages).toEqual([1, 2]);
});

test('sets question heading levels from their own zones', async ({
  page,
  courseInstance,
  testCoursePath,
}) => {
  test.setTimeout(180_000);
  const shortName = 'exam18-lockpoints';
  const infoPath = path.join(
    testCoursePath,
    'courseInstances',
    'Sp15',
    'assessments',
    shortName,
    'infoAssessment.json',
  );
  const original = await fs.readFile(infoPath, 'utf8');
  try {
    await fs.writeFile(
      infoPath,
      JSON.stringify({
        ...JSON.parse(original),
        zones: [
          {
            title: 'Applied questions',
            questions: [
              { id: 'addNumbers', autoPoints: 10 },
              { id: 'partialCredit3', autoPoints: 10 },
            ],
          },
          { questions: [{ id: 'partialCredit2', autoPoints: 10 }] },
        ],
      }),
    );
    await syncCourse(testCoursePath);
    await clearPrintPreparationState(courseInstance.id);
    await openPrintPreparation(page, courseInstance.id, shortName);
    const titles = page.getByRole('checkbox', { name: 'Show zone titles', exact: true });
    await expect(titles).toBeEnabled();
    await titles.check();
    await preparePreview(page);
    const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
    await expect(
      frame.getByRole('heading', { name: 'Applied questions', level: 2, exact: true }),
    ).toBeVisible();
    for (const number of [1, 2, 3]) {
      await expect(
        frame
          .getByRole('region', { name: `Question ${number}`, exact: true })
          .getByRole('heading', {
            name: new RegExp(`^Question ${number}\\b`, 'i'),
          }),
      ).toHaveAttribute('aria-level', number === 3 ? '2' : '3');
    }

    await titles.uncheck();
    await preparePreview(page);
    for (const number of [1, 2, 3]) {
      await expect(
        frame
          .getByRole('region', { name: `Question ${number}`, exact: true })
          .getByRole('heading', { name: new RegExp(`^Question ${number}\\b`, 'i') }),
      ).toHaveAttribute('aria-level', '2');
    }
  } finally {
    await fs.writeFile(infoPath, original);
    await syncCourse(testCoursePath);
  }
});
