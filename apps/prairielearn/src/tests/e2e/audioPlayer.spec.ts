import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('reports load failures and preserves cross-tab usage through submission and storage loss', async ({
  page,
  courseInstance,
}) => {
  const question = await selectQuestionByQid({
    qid: 'audioPlayer',
    course_id: courseInstance.course_id,
  });
  await page.route('**/unavailable.wav', (route) => route.fulfill({ status: 404 }));
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );

  const unavailable = page
    .getByRole('group', { name: 'Unavailable recording', exact: true })
    .getByRole('button', { name: 'Play', exact: true });
  const loadFailure = page.getByText('Audio failed to load; play not used.', { exact: true });
  await expect(loadFailure).toBeVisible();
  await unavailable.click();
  await expect(unavailable).toHaveAttribute('aria-busy', 'false');
  await expect(unavailable).toBeEnabled();
  await expect(loadFailure).toBeVisible();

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
  const exhausted = page.getByRole('status').getByText('No plays left', { exact: true });
  await play.click();
  await expect(exhausted).toBeVisible();
  await page.getByRole('group', { name: 'Play. No plays left', exact: true }).hover();
  await expect(page.getByRole('tooltip', { name: 'No plays left', exact: true })).toBeHidden();

  await otherPlay.click();
  await expect(otherPlay).toBeDisabled();
  await expect(
    otherTab.getByRole('status').getByText('No plays left', { exact: true }),
  ).toBeVisible();
  await expect(otherTab.getByText('Could not start playback.', { exact: true })).toBeHidden();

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
