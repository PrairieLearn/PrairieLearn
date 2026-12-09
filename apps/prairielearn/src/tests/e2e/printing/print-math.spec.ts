import fs from 'node:fs/promises';
import path from 'node:path';

import { load } from 'cheerio';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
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
        <p>Reaction: \(\ce{2H2 + O2 ->[Pt][heat] 2H2O}\)</p>
        <div>\[\ce{2H2 + O2 ->[Pt][heat] 2H2O}\]</div>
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
      await expect(page.locator('mjx-container')).toHaveCount(document === 'assessment' ? 5 : 6);
      await expect(page.getByText(/failed to load|\\ce\{|\\pu\{/)).toHaveCount(0);

      const pdf = await createPdfOutput().produce(page);
      expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);

      const reaction = await page
        .getByText(/^Reaction:/)
        .locator('mjx-container > svg')
        .boundingBox();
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
      expect(word('a\\:blip')).toHaveLength(document === 'assessment' ? 3 : 4);
      expect(xml).not.toMatch(/failed to load|\\ce\{|\\pu\{/);

      const displayReaction = word('w\\:p').filter((_, element) => {
        const paragraph = word(element);
        return paragraph.find('a\\:blip').length === 1 && paragraph.find('w\\:t').length === 0;
      });
      expect(displayReaction).toHaveLength(1);
      expect(displayReaction.find('w\\:jc').attr('w:val')).toBe('center');

      const reactionParagraph = word('w\\:p').filter((_, element) =>
        word(element).find('w\\:t').text().startsWith('Reaction:'),
      );
      expect(reactionParagraph.find('w\\:jc').attr('w:val')).not.toBe('center');
      const reactionImageId = reactionParagraph.find('a\\:blip').attr('r:embed')!;
      const relationships = load(
        (
          await archive.files.find((file) => file.path === 'word/_rels/document.xml.rels')!.buffer()
        ).toString(),
        { xml: true },
      );
      const imagePath = path.posix.join(
        'word',
        relationships(`Relationship[Id="${reactionImageId}"]`).attr('Target')!,
      );
      const image = await archive.files.find((file) => file.path === imagePath)!.buffer();
      const { height } = await sharp(image).metadata();
      // Word captures figures at 2x resolution; both arrow labels must fit in the image.
      expect(height).toBeGreaterThanOrEqual(Math.floor(reaction!.height * 2));
    }
  } finally {
    await fs.writeFile(questionPath, original);
    await syncCourse(testCoursePath);
  }
});
