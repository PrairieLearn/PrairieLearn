import type { Locator } from '@playwright/test';

import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

async function expectPointTagOffset(tag: Locator, point: Locator, x: number, y: number) {
  const position = await point.evaluate((element) => ({
    x: Number(element.getAttribute('cx')),
    y: Number(element.getAttribute('cy')),
  }));
  await expect(tag).toHaveAttribute('x', String(position.x + x));
  await expect(tag).toHaveAttribute('y', String(position.y + y));
}

test('preserves fixed text and math tags across submission, answer, and overlay views', async ({
  page,
  courseInstance,
}) => {
  const question = await selectQuestionByQid({
    qid: 'sketchTags',
    course_id: courseInstance.course_id,
  });
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );
  const sketch = page.locator('.sketchresponse .si-container').first();
  await expect(sketch.locator('.tag:not(.overlay)')).toHaveCount(9);
  await expect(sketch.locator('.tag:not(.overlay) mjx-container')).toHaveCount(2);
  await expect(sketch.locator('mjx-container [data-mml-node="merror"]')).toHaveCount(0);

  const referenceTag = sketch.locator('.tag:not(.overlay)').filter({ hasText: /^Point / });
  await expectPointTagOffset(
    referenceTag,
    sketch.locator('.point.plugin-id-given-point').first(),
    16,
    -12,
  );

  await sketch
    .locator('.si-toolbar > .item')
    .filter({ hasText: 'Student point' })
    .getByRole('button')
    .first()
    .click();
  const canvas = sketch.locator('.si-canvas');
  const box = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(sketch.locator('.point.plugin-id-response')).toHaveCount(1);

  const requestPromise = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      request.postData()?.includes('tags-sketchresponse-submission') === true,
  );
  await page.getByRole('button', { name: /Save & Grade/ }).click();
  const request = await requestPromise;
  const form = request.postDataJSON() as Record<string, string>;
  const saved = JSON.parse(
    Buffer.from(form['tags-sketchresponse-submission'], 'base64').toString(),
  ) as {
    data: Record<string, { tag?: string }[]>;
    gradeable: Record<string, { tag?: string }[]>;
  };
  expect(saved.data['given-point'][0].tag).toBe(String.raw`Point \(A_1\)`);
  expect(saved.gradeable['given-point'][0].tag).toBe(String.raw`Point \(A_1\)`);
  expect(saved.data.response[0].tag).toBeUndefined();
  expect(saved.gradeable.response[0].tag).toBeUndefined();

  const submission = page.getByTestId('submission-with-feedback').first();
  await expect(submission.locator('.tag:not(.overlay)')).toHaveCount(9);
  const answer = page.locator('.answer-body');
  await expect(answer.locator('.tag')).toHaveCount(10);
  await expectPointTagOffset(
    submission.locator('.tag:not(.overlay)').filter({ hasText: /^Point / }),
    submission.locator('.point.plugin-id-given-point').first(),
    16,
    -12,
  );
  await expectPointTagOffset(
    answer.locator('.tag').filter({ hasText: /^Origin / }),
    answer.locator('.point.plugin-id-response'),
    0,
    18,
  );

  const overlayToggle = submission.getByRole('button', { name: 'Toggle solution display' });
  const overlayTag = submission.locator('.tag.overlay');
  await expect(overlayTag).toHaveCount(1);
  await expect(overlayTag).toBeVisible();
  await expectPointTagOffset(
    overlayTag,
    submission.locator('.point.plugin-id-response-solution-overlay'),
    0,
    18,
  );
  await overlayToggle.click();
  await expect(overlayToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(overlayTag).toBeHidden();
  await overlayTag.evaluate((element) => {
    const laterTag = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    laterTag.setAttribute('class', 'overlay');
    laterTag.setAttribute('x', '50');
    laterTag.setAttribute('y', '50');
    laterTag.textContent = 'Later solution annotation';
    element.parentElement!.append(laterTag);
  });
  const laterTag = submission.getByText('Later solution annotation', { exact: true });
  await expect(laterTag).toBeHidden();
  await overlayToggle.click();
  await expect(overlayToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(overlayTag).toBeVisible();
  await expect(laterTag).toBeVisible();
});
