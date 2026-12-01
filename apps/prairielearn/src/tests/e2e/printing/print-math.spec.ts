import fs from 'node:fs/promises';
import path from 'node:path';

import { load } from 'cheerio';
import { PDFDocument } from 'pdf-lib';
import * as unzipper from 'unzipper';

import { createPdfOutput } from '../../../lib/printing/pdf-output.js';
import { syncCourse } from '../../helperCourse.js';
import { createTest, expect } from '../fixtures.js';

import {
  createPrintableForm,
  downloadPrintableWord,
  savePrintSettings,
  waitForPrintablePage,
} from './utils.js';

const test = createTest({ features: { 'printable-assessments': true } });

test.describe.configure({ timeout: 180_000 });

test('prints chemical formulas, reactions, and units in PDF and Word', async ({
  page,
  courseInstance,
  testCoursePath,
}) => {
  const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
  const original = await fs.readFile(questionPath, 'utf8');
  try {
    await fs.writeFile(
      questionPath,
      String.raw`<pl-question-panel>
        <p>Formula: \(\ce{H2O}\)</p>
        <p>Salt: \(\ce{NaCl}\)</p>
        <p>Reaction: \(\ce{2H2 + O2 ->[Pt] 2H2O}\)</p>
        <p>Concentration: \(\pu{1 mol/L}\)</p>
      </pl-question-panel>
      <pl-number-input answers-name="c"></pl-number-input>
      <pl-answer-panel><p>Reverse reaction: \(\ce{2H2O -> 2H2 + O2}\)</p></pl-answer-panel>`,
    );
    await syncCourse(testCoursePath);
    const { printUrl, printForm } = await createPrintableForm(
      courseInstance,
      'exam20-assessmentTools',
    );
    const search = await savePrintSettings(printForm, {
      includeCoverPage: false,
      excludedQuestions: ['2'],
    });

    for (const document of ['assessment', 'answer_key'] as const) {
      await page.goto(`${printUrl}/preview?${search}&document=${document}`);
      await waitForPrintablePage(page);
      await expect(page.getByText('Formula:', { exact: false })).toBeVisible();
      await expect(page.locator('[data-mjx-error]')).toHaveCount(0);
      await expect(page.locator('mjx-container')).toHaveCount(document === 'assessment' ? 4 : 5);
      await expect(page.getByText(/failed to load|\\ce\{|\\pu\{/)).toHaveCount(0);

      const pdf = await createPdfOutput().produce(page);
      expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);

      const response = await downloadPrintableWord(page, printUrl, document);
      expect(response.status()).toBe(200);
      const archive = await unzipper.Open.buffer(await response.body());
      const xml = (
        await archive.files.find((file) => file.path === 'word/document.xml')!.buffer()
      ).toString();
      const word = load(xml, { xml: true });
      expect(word('m\\:t').text()).toContain('NaCl');
      expect(word('m\\:t').text()).toContain('mol');
      expect(word('m\\:t').text()).not.toContain('A');
      expect(word('m\\:t').text()).not.toMatch(/[\uE000-\uF8FF]/);
      expect(word('a\\:blip')).toHaveLength(document === 'assessment' ? 2 : 3);
      expect(xml).not.toMatch(/failed to load|\\ce\{|\\pu\{/);
    }
  } finally {
    await fs.writeFile(questionPath, original);
    await syncCourse(testCoursePath);
  }
});
