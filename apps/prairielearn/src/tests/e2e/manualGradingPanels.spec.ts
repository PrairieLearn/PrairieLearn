import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('manual grading panels collapse independently', async ({ page, courseInstance }) => {
  const question = await selectQuestionByQid({
    qid: 'addNumbers',
    course_id: courseInstance.course_id,
  });
  const preview = `/pl/course/${courseInstance.course_id}/question/${question.id}/preview`;
  const toggleQuestion = page.getByRole('button', { name: 'Toggle question', exact: true });
  const toggleAnswer = page.getByRole('button', { name: 'Toggle correct answer' });
  await page.goto(preview);
  await expect(toggleQuestion).toHaveCount(0);
  await page.goto(`${preview}?manual_grading_preview=true`);
  await toggleQuestion.press('Enter');
  await expect(page.getByText('Consider two numbers', { exact: false })).toBeHidden();
  await expect(toggleAnswer).toHaveAttribute('aria-expanded', 'true');
  await toggleAnswer.press('Space');
  await expect(page.locator('.answer-body')).toBeHidden();
  await toggleQuestion.press('Enter');
  await expect(page.getByText('Consider two numbers', { exact: false })).toBeVisible();
  await expect(toggleAnswer).toHaveAttribute('aria-expanded', 'false');
  await toggleAnswer.press('Space');
  await expect(page.locator('.answer-body')).toBeVisible();
});
