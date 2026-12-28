import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('correct answers use the available width on a phone', async ({ page, courseInstance }) => {
  const question = await selectQuestionByQid({
    course_id: courseInstance.course_id,
    qid: 'orderBlocks',
  });
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(
    `/pl/course/${courseInstance.course_id}/question/${question.id}/preview?manual_grading_preview=true`,
  );
  const answer = page.locator('.pl-order-blocks-correct-answer.pl-order-blocks-right').first();
  await expect(answer).toBeVisible();
  const widthRatio = () =>
    answer.evaluate(
      (element) => element.getBoundingClientRect().width / element.parentElement!.clientWidth,
    );
  expect(await widthRatio()).toBeGreaterThan(0.85);
  const source = page.getByRole('listbox', { name: 'Options Area' }).first();
  const sourceWidth = () =>
    source.evaluate((el) => {
      const columns = el.parentElement!.parentElement!;
      return el.firstElementChild!.getBoundingClientRect().width / columns.clientWidth;
    });
  expect(await sourceWidth()).toBeGreaterThan(0.4);
  await page.setViewportSize({ width: 1280, height: 800 });
  expect(await widthRatio()).toBeLessThan(0.55);
});
