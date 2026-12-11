import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('preserves cross-tab usage through submission and storage loss', async ({
  page,
  courseInstance,
}) => {
  const question = await selectQuestionByQid({
    qid: 'audioPlayer',
    course_id: courseInstance.course_id,
  });
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );

  const variantId = await page
    .locator('form.question-form input[name="__variant_id"]')
    .inputValue();
  const otherUrl = new URL(page.url());
  otherUrl.searchParams.set('variant_id', variantId);
  const otherTab = await page.context().newPage();
  await otherTab.goto(otherUrl.toString());
  const otherPlay = otherTab
    .getByRole('group', { name: 'Listening prompt', exact: true })
    .getByRole('button', { name: 'Play', exact: true });
  await expect(otherPlay).toBeEnabled();

  const play = page
    .getByRole('group', { name: 'Listening prompt', exact: true })
    .getByRole('button', { name: 'Play', exact: true });
  await play.click();
  await expect(page.getByRole('status').getByText('No plays left', { exact: true })).toBeVisible();

  await otherTab.getByRole('textbox', { name: 'Answer' }).fill('-1');
  await otherTab.getByRole('button', { name: 'Save only', exact: true }).click();
  await expect(otherTab.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
  await otherTab.evaluate(() => localStorage.clear());
  await otherTab.reload();
  await expect(
    otherTab.getByRole('status').getByText('No plays left', { exact: true }),
  ).toBeVisible();
  await expect(otherPlay).toBeDisabled();
});
