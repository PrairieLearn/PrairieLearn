import fs from 'node:fs/promises';
import path from 'node:path';

import { syncCourse } from '../helperCourse.js';

import { expect, test } from './fixtures.js';

test('keeps audio tests stable and preserves the playback budget through reloads, navigation, and submissions', async ({
  page,
  browser,
  testCoursePath,
  courseInstance,
}) => {
  test.setTimeout(60_000);
  const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
  const original = await fs.readFile(questionPath, 'utf8');
  const audioPath = path.join(
    testCoursePath,
    'questions/addNumbers/clientFilesQuestion/playback-test.wav',
  );

  // A short PCM clip exercises real browser playback without slowing down the test.
  const audio = Buffer.alloc(44 + 8000);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(audio.length - 44, 40);

  try {
    await fs.mkdir(path.dirname(audioPath), { recursive: true });
    await fs.writeFile(audioPath, audio);
    await fs.writeFile(
      questionPath,
      `${original}
        <pl-question-panel>
          <pl-audio-player file-name="playback-test.wav" max-plays="2" label="Listening prompt"></pl-audio-player>
        </pl-question-panel>`,
    );
    await syncCourse(testCoursePath);
    await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
    await page.getByRole('link', { name: 'Homework for automatic test suite' }).click();
    // Delay initialization to exercise the server-rendered loading state.
    await page.route('**/pl-audio-player.js', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'cache-control': 'no-store' },
        body: `document.addEventListener('initialize-audio-player', () => {
          ${await response.text()}
        });`,
      });
    });
    await page.getByRole('link', { name: 'Add two numbers' }).click();
    const questionUrl = page.url();
    const controls = page.getByRole('group', { name: 'Listening prompt', exact: true });
    const loading = page.getByText('Loading audio player...', { exact: true });
    await expect(loading).toBeVisible();
    await expect(page.locator('audio')).toBeHidden();
    await expect(page.locator('audio')).not.toHaveAttribute('controls');
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('loading-player.png') });
    await page.evaluate(() => document.dispatchEvent(new Event('initialize-audio-player')));
    await expect(controls).toBeVisible();
    await expect(loading).toBeHidden();
    await page.unroute('**/pl-audio-player.js');
    await expect(page.getByText('Listening prompt', { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('labeled-player.png') });
    const originalViewport = page.viewportSize()!;
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await controls.scrollIntoViewIfNeeded();
      const layout = controls.evaluate((element) => {
        const testSound = element.querySelector<HTMLButtonElement>(
          'button[aria-label="Play test sound"]',
        )!;
        const mute = element.querySelector<HTMLButtonElement>('button[aria-label="Mute"]')!;
        const seek = element.querySelector<HTMLInputElement>('input[aria-label="Seek"]')!;
        const dots = element.querySelector<HTMLElement>('.pl-audio-player-test-sound-progress')!;
        const bounds = () =>
          [element.parentElement!, element, ...element.children].map((child) => {
            const { x, y, width, height } = child.getBoundingClientRect();
            return { x, y, width, height };
          });
        const snapshot = () => ({
          bounds: bounds(),
          seekVisibility: getComputedStyle(seek).visibility,
          dotsVisibility: getComputedStyle(dots).visibility,
          buttonHeights: [testSound, mute].map((button) => button.getBoundingClientRect().height),
          testButtonBackground: getComputedStyle(testSound).backgroundColor,
          testButtonOpacity: getComputedStyle(testSound).opacity,
        });
        const before = snapshot();
        return new Promise<{ before: typeof before; during: typeof before; after: typeof before }>(
          (resolve) => {
            element.addEventListener(
              'click',
              () => {
                const during = snapshot();
                const observer = new MutationObserver(() => {
                  if (testSound.disabled) return;
                  observer.disconnect();
                  resolve({ before, during, after: snapshot() });
                });
                observer.observe(testSound, { attributes: true, attributeFilter: ['disabled'] });
              },
              { once: true },
            );
          },
        );
      });
      await controls.getByRole('button', { name: 'Play test sound', exact: true }).click();
      await page.screenshot({ path: test.info().outputPath(`audio-test-${width}.png`) });
      const result = await layout;
      expect(result.during.bounds).toEqual(result.before.bounds);
      expect(result.after.bounds).toEqual(result.before.bounds);
      expect(result.during.seekVisibility).toBe('hidden');
      expect(result.during.dotsVisibility).toBe('visible');
      expect(result.during.buttonHeights[0]).toBe(result.during.buttonHeights[1]);
      expect(result.during.testButtonBackground).toBe('rgb(13, 110, 253)');
      expect(result.during.testButtonOpacity).toBe('1');
      await expect(controls.getByRole('slider', { name: 'Seek', exact: true })).toBeVisible();
      await expect(page.getByText('2 plays left.', { exact: true })).toBeVisible();
    }
    await page.setViewportSize(originalViewport);
    const withoutJavaScript = await browser.newPage({ javaScriptEnabled: false });
    try {
      await withoutJavaScript.goto(questionUrl);
      await expect(withoutJavaScript.locator('audio')).toBeHidden();
      await expect(withoutJavaScript.locator('audio')).not.toHaveAttribute('controls');
      await expect(
        withoutJavaScript.getByText('JavaScript is required to play this audio.', { exact: true }),
      ).toBeVisible();
      await withoutJavaScript.screenshot({
        path: test.info().outputPath('javascript-disabled.png'),
      });
    } finally {
      await withoutJavaScript.close();
    }
    const play = controls.getByRole('button', { name: 'Play', exact: true });
    await expect(page.getByText('2 plays left.', { exact: true })).toBeVisible();
    await expect(controls.getByRole('slider', { name: 'Seek', exact: true })).toBeDisabled();
    await controls.getByRole('button', { name: 'Mute', exact: true }).click();
    await expect(play).toBeDisabled();
    await controls
      .getByRole('group', { name: 'Play. Unmute or increase the volume to play.', exact: true })
      .press('Enter');
    await expect(
      controls.getByRole('tooltip', {
        name: 'Unmute or increase the volume to play.',
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText('2 plays left.', { exact: true })).toBeVisible();
    await controls.getByRole('button', { name: 'Unmute', exact: true }).click();
    await expect(play).toBeEnabled();
    const volume = controls.getByRole('slider', { name: 'Volume', exact: true });
    await volume.fill('0');
    await expect(play).toBeDisabled();
    await page.reload();
    await expect(play).toBeDisabled();
    await expect(volume).toHaveValue('0');
    await volume.fill('0.5');
    await expect(play).toBeEnabled();
    await play.click();
    await expect(page.getByText('1 play left.', { exact: true })).toBeVisible();
    await expect(play).toBeVisible();
    await page.reload();
    await expect(page.getByText('1 play left.', { exact: true })).toBeVisible();

    await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
    await page.goto(questionUrl);
    await expect(page.getByText('1 play left.', { exact: true })).toBeVisible();
    const otherTab = await page.context().newPage();
    await otherTab.goto(questionUrl);
    await expect(otherTab.getByText('1 play left.', { exact: true })).toBeVisible();
    await otherTab.close();

    await page.getByRole('textbox').fill('-1');
    await page.getByRole('button', { name: 'Save only', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
    await expect(page.getByText('1 play left.', { exact: true })).toBeVisible();
    await play.click();
    await expect(
      page.getByRole('paragraph').getByText('No plays left.', { exact: true }),
    ).toBeVisible();
    await expect(play).toBeDisabled();

    await page.getByRole('button', { name: /Save & Grade/ }).click();
    await expect(page.getByRole('heading', { name: 'Submitted answer' })).toHaveCount(2);
    await expect(
      page.getByRole('paragraph').getByText('No plays left.', { exact: true }),
    ).toBeVisible();
    await expect(play).toBeDisabled();
    // Restore from the submitted count alone, without browser-local recovery.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(
      page.getByRole('paragraph').getByText('No plays left.', { exact: true }),
    ).toBeVisible();
    await expect(play).toBeDisabled();
    await page.screenshot({ path: test.info().outputPath('exhausted-after-reload.png') });
  } finally {
    await fs.writeFile(questionPath, original);
    await fs.rm(audioPath);
    await syncCourse(testCoursePath);
  }
});
