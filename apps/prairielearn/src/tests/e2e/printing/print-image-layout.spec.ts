import fs from 'node:fs/promises';
import path from 'node:path';

import { syncCourse } from '../../helperCourse.js';
import { createTest, expect } from '../fixtures.js';

import { createPrintableForm, waitForPrintablePage } from './utils.js';

const test = createTest({ features: { 'printable-assessments': true } }).extend<{
  imageQuestion: (html: string) => Promise<string>;
}>({
  imageQuestion: async ({ testCoursePath, courseInstance }, provide) => {
    const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
    const original = await fs.readFile(questionPath, 'utf8');
    try {
      await provide(async (html) => {
        await fs.writeFile(questionPath, html);
        await syncCourse(testCoursePath);
        const { printUrl } = await createPrintableForm(courseInstance, 'exam20-assessmentTools');
        return `${printUrl}/preview`;
      });
    } finally {
      await fs.writeFile(questionPath, original);
      await syncCourse(testCoursePath);
    }
  },
});

test.describe.configure({ timeout: 180_000 });

test('prints interactive drawing content once without its tools', async ({
  page,
  imageQuestion,
}) => {
  const preview = await imageQuestion(`
    <pl-question-panel><p>Draw the matching shape.</p></pl-question-panel>
    <pl-drawing gradable="true" answers-name="drawing" width="180" height="120" grid-size="0" aria-label="Reference diagram" hide-answer-panel="false">
      <pl-drawing-initial>
        <pl-rectangle x1="90" y1="60" width="60" height="40" color="#ff0000"></pl-rectangle>
      </pl-drawing-initial>
      <pl-drawing-answer>
        <pl-vector x1="90" y1="60" angle="0"></pl-vector>
      </pl-drawing-answer>
      <pl-controls>
        <pl-controls-group label="Drawing tools">
          <pl-drawing-button type="pl-vector"></pl-drawing-button>
        </pl-controls-group>
      </pl-controls>
    </pl-drawing>
  `);
  const response = await page.goto(
    `${preview}?paper_size=Letter&exclude_question=2&include_cover=false`,
  );
  expect(response!.ok()).toBe(true);
  await waitForPrintablePage(page);

  const diagram = page.getByRole('img', { name: 'Reference diagram', exact: true });
  await expect(diagram).toHaveCount(1);
  await expect(page.getByText('Drawing tools', { exact: true })).toHaveCount(0);
  const pixel = await diagram.evaluate((image: HTMLImageElement) => {
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data];
  });
  expect(pixel).toEqual([255, 0, 0, 255]);
  const source = await page.evaluate(() =>
    JSON.parse(document.getElementById('pl-print-docx-source')!.textContent),
  );
  expect(source.figures).toEqual([
    expect.objectContaining({ alt: 'Reference diagram', width: 182, height: 122 }),
  ]);
});

function imageChoices({
  element,
  dimensions,
}: {
  element: 'pl-multiple-choice' | 'pl-checkbox';
  dimensions: { width: number; height: number }[];
}): string {
  const choices = dimensions.map(({ width, height }, index) => {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#ddd"/><circle cx="${width / 2}" cy="${height / 2}" r="${height / 3}" fill="#222"/></svg>`,
    ).toString('base64');
    return `<pl-answer correct="${index === 0}"><div class="container-fluid mb-3"><img src="data:image/svg+xml;base64,${svg}" width="${width}" alt="Image choice ${index + 1}" /></div></pl-answer>`;
  });
  return `<pl-question-panel><p>Choose the matching diagram.</p></pl-question-panel><${element} answers-name="image" order="fixed">${choices.join('')}</${element}>`;
}

test('fits image choices uniformly within the paper and requested question block', async ({
  page,
  imageQuestion,
}) => {
  const preview = await imageQuestion(
    imageChoices({
      element: 'pl-multiple-choice',
      dimensions: Array.from({ length: 4 }, () => ({ width: 250, height: 250 })),
    }),
  );
  for (const [paperSize, blockSize] of [
    ['Letter', 'auto'],
    ['A4', 'auto'],
    ['Letter', 'half'],
  ]) {
    const response = await page.goto(
      `${preview}?exclude_question=2&paper_size=${paperSize}&block_size=${blockSize}`,
    );
    expect(response!.ok()).toBe(true);
    await waitForPrintablePage(page);
    const images = page.getByRole('img', { name: /^Image choice / });
    await expect(images).toHaveCount(4);
    const measurements = await images.evaluateAll((elements) =>
      elements.map((element) => {
        const bounds = element.getBoundingClientRect();
        const page = element.closest('.pagedjs_page')!;
        const area = page.querySelector('.pagedjs_area')!.getBoundingClientRect();
        const question = element.closest('.printing-question')!.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          page: page.getAttribute('data-page-number'),
          overflow: Math.max(
            area.left - bounds.left,
            bounds.right - area.right,
            area.top - bounds.top,
            bounds.bottom - area.bottom,
            bounds.bottom - question.bottom,
          ),
          questionHeight: question.height,
          pageHeight: area.height,
        };
      }),
    );
    expect(new Set(measurements.map(({ page }) => page)).size).toBe(1);
    for (const image of measurements) {
      expect(image.width).toBeGreaterThan(0);
      expect(image.width).toBeLessThan(250);
      expect(image.width).toBeCloseTo(measurements[0].width, 1);
      expect(image.height).toBeCloseTo(measurements[0].height, 1);
      expect(image.width / image.height).toBeCloseTo(1, 2);
      expect(image.overflow).toBeLessThanOrEqual(1);
      expect(image.width).toBeGreaterThanOrEqual(125);
      expect(image.questionHeight).toBeLessThanOrEqual(image.pageHeight + 1);
    }
  }
  const response = await page.goto(
    `${preview}?exclude_question=2&paper_size=Letter&document=answer_key&block_size=auto`,
  );
  expect(response!.ok()).toBe(true);
  await waitForPrintablePage(page);
  await expect(
    page.locator('[data-print-answer-key]').getByRole('img', {
      name: 'Image choice 1',
      exact: true,
    }),
  ).toHaveCount(1);
  await expect(page.getByRole('img', { name: /^Image choice / })).toHaveCount(5);
});

test('lets image choices flow across pages before shrinking them below legible size', async ({
  page,
  imageQuestion,
}) => {
  const preview = await imageQuestion(
    imageChoices({
      element: 'pl-multiple-choice',
      dimensions: Array.from({ length: 10 }, () => ({ width: 250, height: 250 })),
    }),
  );
  for (const paperSize of ['Letter', 'A4']) {
    await page.goto(`${preview}?exclude_question=2&paper_size=${paperSize}`);
    await waitForPrintablePage(page);
    const images = page.getByRole('img', { name: /^Image choice / });
    await expect(images).toHaveCount(10);
    const measurements = await images.evaluateAll((elements) =>
      elements.map((element) => {
        const bounds = element.getBoundingClientRect();
        const page = element.closest('.pagedjs_page')!;
        const area = page.querySelector('.pagedjs_area')!.getBoundingClientRect();
        return {
          width: bounds.width,
          height: bounds.height,
          page: page.getAttribute('data-page-number'),
          overflow: Math.max(
            area.left - bounds.left,
            bounds.right - area.right,
            area.top - bounds.top,
            bounds.bottom - area.bottom,
          ),
        };
      }),
    );
    expect(new Set(measurements.map(({ page }) => page)).size).toBeGreaterThan(1);
    for (const image of measurements) {
      expect(image.width).toBeGreaterThanOrEqual(125);
      expect(image.height).toBeGreaterThanOrEqual(125);
      expect(image.overflow).toBeLessThanOrEqual(1);
    }
  }
});

test('moves a question that outgrows its requested block to the next page', async ({
  page,
  imageQuestion,
}) => {
  const preview = await imageQuestion(
    `<style>
      .printing-question[data-question-number="1"] { min-height: calc(var(--assessment-print-content-height) / 2 - 30px); }
      .printing-question[data-question-number="2"] { min-height: calc(var(--assessment-print-content-height) / 2 + 30px); }
    </style><pl-question-panel><p>Keep this question on the first page.</p></pl-question-panel><pl-integer-input answers-name="value" correct-answer="1"></pl-integer-input>`,
  );

  await page.goto(`${preview}?paper_size=Letter&block_size=half`);
  await waitForPrintablePage(page);
  const questions = page.getByRole('region', { name: /^Question [12]$/ });
  await expect(questions).toHaveCount(2);
  const layout = await questions.evaluateAll((elements) =>
    elements.map((element) => ({
      page: element.closest('.pagedjs_page')?.getAttribute('data-page-number'),
      measuredHeight: Number((element as HTMLElement).dataset.printMeasuredHeight),
      reservedHeight: Number((element as HTMLElement).dataset.printReservedHeight),
      actualHeight: element.getBoundingClientRect().height,
      pageOverflow:
        element.getBoundingClientRect().bottom -
        element.closest('.pagedjs_page')!.querySelector('.pagedjs_area')!.getBoundingClientRect()
          .bottom,
    })),
  );
  expect(Number(layout[1].page)).toBe(Number(layout[0].page) + 1);
  expect(layout[1].measuredHeight).toBeGreaterThan(layout[0].reservedHeight);
  expect(layout[1].reservedHeight).toBeCloseTo(layout[1].measuredHeight, 1);
  expect(layout[1].actualHeight).toBeCloseTo(layout[1].measuredHeight, 1);
  expect(layout[1].pageOverflow).toBeLessThanOrEqual(1);
});

test('flows content that outgrows a page without removing text or images', async ({
  page,
  imageQuestion,
}) => {
  const paragraphs = Array.from(
    { length: 40 },
    (_, index) => `<p>Printed instruction ${index + 1} must remain readable.</p>`,
  ).join('');
  const preview = await imageQuestion(
    `<pl-question-panel>${paragraphs}</pl-question-panel>${imageChoices({
      element: 'pl-checkbox',
      dimensions: Array.from({ length: 2 }, () => ({ width: 60, height: 30 })),
    })}`,
  );
  const response = await page.goto(
    `${preview}?exclude_question=2&paper_size=Letter&block_size=half`,
  );
  expect(response!.ok()).toBe(true);
  await waitForPrintablePage(page);
  await expect(page.getByText('Printed instruction 40 must remain readable.')).toHaveCount(1);
  const images = page.locator('img[alt^="Image choice "]');
  await expect(images).toHaveCount(2);
  for (const image of await images.all()) {
    const bounds = await image.boundingBox();
    expect(bounds!.width).toBeCloseTo(60, 1);
    expect(bounds!.height).toBeCloseTo(30, 1);
  }
});
