import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('dragging toward an offscreen answer scrolls the page', async ({ page, courseInstance }) => {
  const question = await selectQuestionByQid({
    course_id: courseInstance.course_id,
    qid: 'orderBlocks',
  });
  await page.setViewportSize({ width: 800, height: 360 });
  await page.goto(`/pl/course/${courseInstance.course_id}/question/${question.id}/preview`);
  const options = page
    .locator('[name="hw3_q1_c"]')
    .and(page.getByRole('listbox', { name: 'Options Area' }));
  const handle = options.locator('.pl-order-block-handle').first();
  await expect(handle).toBeVisible();
  await handle.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await handle.hover();
  const answer = page
    .locator('[name="hw3_q1_c"]')
    .and(page.getByRole('listbox', { name: 'Answer Area' }));
  await expect(answer).not.toBeInViewport();
  await page.mouse.down();
  try {
    await page.mouse.move(320, 336, { steps: 12 });
    await expect(answer).toBeInViewport();
    await answer.hover();
  } finally {
    await page.mouse.up();
  }
  await expect(answer.getByRole('option')).toHaveCount(1);
});
