import { withResolvers } from '@prairielearn/utils';

import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

test('prepares generated audio, retries a failure, and counts only actual playback', async ({
  page,
  courseInstance,
}) => {
  const question = await selectQuestionByQid({
    qid: 'audioPlayer',
    course_id: courseInstance.course_id,
  });
  const release = withResolvers<undefined>();
  let requests = 0;
  await page.route('**/generatedFilesQuestion/variant/*/generated.wav', async (route) => {
    requests += 1;
    if (requests === 1) {
      await release.promise;
      await route.fulfill({ status: 500 });
    } else {
      await route.continue();
    }
  });

  try {
    await page.goto(
      `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
    );
    const controls = page.getByRole('group', { name: 'Generated recording', exact: true });
    const play = controls.getByRole('button', { name: 'Play', exact: true });
    const seek = controls.getByRole('slider', { name: 'Seek', exact: true });
    const remaining = controls.getByRole('status');
    await expect(
      page.getByRole('paragraph').getByText('Preparing audio...', { exact: true }),
    ).toBeVisible();
    await expect(play).toBeDisabled();
    await expect(play).toHaveAttribute('aria-busy', 'true');
    await expect(seek).toBeDisabled();
    await expect(controls.getByRole('slider', { name: 'Volume' })).toBeEnabled();
    await controls.getByRole('button', { name: 'Play test sound' }).click();
    await expect(remaining.getByText('1 left', { exact: true })).toBeVisible();

    release.resolve(undefined);
    await expect(
      page.getByText('Audio could not be prepared; play not used.', { exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(play).toBeEnabled();
    await expect(seek).toBeEnabled();
    await seek.focus();
    await seek.press('ArrowRight');
    await expect(seek).toHaveValue('0.01');
    await expect(remaining.getByText('1 left', { exact: true })).toBeVisible();
    expect(requests).toBe(2);

    await play.click();
    await expect(remaining.getByText('No plays left', { exact: true })).toBeVisible();
    await expect(play).toBeDisabled();
  } finally {
    release.resolve(undefined);
  }
});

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
