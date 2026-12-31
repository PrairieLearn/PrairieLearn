import fs from 'node:fs/promises';

import { load } from 'cheerio';
import * as unzipper from 'unzipper';

import { selectOptionalPrintForm } from '../../../models/print-form.js';
import { expect } from '../fixtures.js';

import {
  ACTIVE_PREVIEW_FRAME_SELECTOR,
  chooseDownload,
  clearPrintPreparationState,
  downloadPreparedFile,
  openPrintPreparation,
  preparePreview,
  test,
} from './print-preparation-utils.js';

test('keeps custom cover instructions through edits, reloads, and Word exports, including empty instructions', async ({
  page,
  courseInstance,
}) => {
  test.setTimeout(180_000);
  await clearPrintPreparationState(courseInstance.id);
  const assessment = await openPrintPreparation(
    page,
    courseInstance.id,
    'exam25-printingAutomated',
  );
  await preparePreview(page);
  const enabled = page.getByRole('checkbox', { name: 'Custom instructions', exact: true });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  const instructions = page.getByRole('textbox', { name: 'Cover instructions', exact: true });
  await expect(instructions).toHaveValue(/Write your name and identifying information/);
  await expect(instructions).toHaveValue(/Calculators are allowed/);

  const custom = 'Bring a **blue pen**.\n\nAnswer only questions assigned to your section.';
  await instructions.fill(custom);
  await page.getByRole('checkbox', { name: 'Include grading table', exact: true }).check();
  await expect(instructions).toHaveValue(custom);
  await page.getByRole('button', { name: 'Save instructions', exact: true }).click();
  const printFormId = new URL(page.url()).searchParams.get('form')!;
  await expect
    .poll(
      async () =>
        (await selectOptionalPrintForm({ printFormId, assessmentId: assessment.id }))!.settings
          .customInstructions,
    )
    .toBe(custom);
  await page.reload();
  await expect(enabled).toBeChecked();
  await expect(instructions).toHaveValue(custom);
  await preparePreview(page);
  const frame = page.frameLocator(ACTIVE_PREVIEW_FRAME_SELECTOR);
  const box = frame.getByRole('region', { name: 'Instructions', exact: true });
  await expect(box).toContainText('Bring a blue pen.');
  await expect(box.locator('strong')).toHaveText('blue pen');
  await expect(box).not.toContainText('Write your name');
  await expect(box).not.toContainText('Calculators are allowed');
  await page.screenshot({ path: test.info().outputPath('custom-cover-instructions.png') });

  const download = await downloadPreparedFile(
    page,
    () => chooseDownload(page, 'Download Form A1 Word (.docx)'),
    'docx',
  );
  const archive = await unzipper.Open.buffer(await fs.readFile(await download.path()));
  const xml = (
    await archive.files.find((file) => file.path === 'word/document.xml')!.buffer()
  ).toString();
  const word = load(xml, { xml: true });
  expect(word('w\\:t').text()).toContain('Bring a blue pen.');
  expect(word('w\\:t').text()).not.toContain('Calculators are allowed');

  await instructions.fill('');
  await page.getByRole('button', { name: 'Save instructions', exact: true }).click();
  await preparePreview(page);
  await expect(box).toHaveCount(0);
  const emptyDownload = await downloadPreparedFile(
    page,
    () => chooseDownload(page, 'Download Form A1 Word (.docx)'),
    'docx',
  );
  const emptyArchive = await unzipper.Open.buffer(await fs.readFile(await emptyDownload.path()));
  const emptyXml = (
    await emptyArchive.files.find((file) => file.path === 'word/document.xml')!.buffer()
  ).toString();
  const emptyWord = load(emptyXml, { xml: true });
  expect(
    emptyWord('w\\:t').filter((_, node) => emptyWord(node).text() === 'Instructions'),
  ).toHaveLength(0);

  await enabled.uncheck();
  await preparePreview(page);
  await expect(box).toContainText('Write your name and identifying information');
  await expect(box).toContainText('Calculators are allowed');
});
