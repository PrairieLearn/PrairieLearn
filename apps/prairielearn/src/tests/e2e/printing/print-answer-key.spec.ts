import fs from 'node:fs/promises';
import path from 'node:path';

import * as unzipper from 'unzipper';

import { syncCourse } from '../../helperCourse.js';
import { createTest, expect } from '../fixtures.js';

import {
  createPrintableForm,
  downloadPrintableWord,
  savePrintSettings,
  waitForPrintablePage,
} from './utils.js';

const test = createTest({ features: { 'printable-assessments': true } });

test('keeps long answer-panel explanations and equations within the printed pages', async ({
  page,
  courseInstance,
  testCoursePath,
}) => {
  test.setTimeout(180_000);
  const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
  const original = await fs.readFile(questionPath, 'utf8');
  const steps = Array.from({ length: 30 }, (_, index) => `Solution step ${index + 1}.`);
  const solution = steps
    .map(
      (
        step,
      ) => String.raw`<p><strong>${step}</strong> The electron was ejected from the 5s orbital. Calculate the resulting energy for the atom or ion. The detailed solution must wrap within the answer panel and remain readable on paper.</p>
        \begin{align*} E_n &= -(2.179 \times 10^{-18}\,\mathrm{J})\frac{Z^2}{n^2} \end{align*}`,
    )
    .join('');
  try {
    await fs.writeFile(
      questionPath,
      `<pl-question-panel><p>Calculate the atomic number.</p></pl-question-panel>
        <pl-number-input answers-name="atomic_number" correct-answer="1"></pl-number-input>
        <pl-answer-panel>${solution}</pl-answer-panel>`,
    );
    await syncCourse(testCoursePath);
    const { printUrl, printForm } = await createPrintableForm(
      courseInstance,
      'exam20-assessmentTools',
    );
    const query = await savePrintSettings(printForm, {
      includeCoverPage: false,
      excludedQuestions: ['2'],
    });
    await page.goto(`${printUrl}/preview?${query}&document=answer_key`);
    await waitForPrintablePage(page);
    expect(await page.locator('.pagedjs_page').count()).toBeGreaterThan(1);
    for (const step of steps) {
      await expect(page.getByText(step, { exact: true })).toHaveCount(1);
    }
    const overflow = await page
      .locator('.printing-answer-key-content p, .printing-answer-key-content mjx-container > svg')
      .evaluateAll((elements) =>
        elements.flatMap((element) => {
          const area = element.closest('.pagedjs_area')!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(element);
          const bounds =
            element.tagName.toLowerCase() === 'svg'
              ? [element.getBoundingClientRect()]
              : [...range.getClientRects()];
          return bounds.map((rect) =>
            Math.max(
              area.left - rect.left,
              rect.right - area.right,
              area.top - rect.top,
              rect.bottom - area.bottom,
            ),
          );
        }),
      );
    expect(Math.max(...overflow)).toBeLessThanOrEqual(1);

    const response = await downloadPrintableWord(page, printUrl, 'answer_key');
    expect(response.status()).toBe(200);
    const archive = await unzipper.Open.buffer(await response.body());
    const xml = (
      await archive.files.find((file) => file.path === 'word/document.xml')!.buffer()
    ).toString();
    for (const step of steps) expect(xml).toContain(step);
    expect(xml).toContain('<m:oMath>');
  } finally {
    await fs.writeFile(questionPath, original);
    await syncCourse(testCoursePath);
  }
});
