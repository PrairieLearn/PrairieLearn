import fs from 'node:fs/promises';
import path from 'node:path';

import { syncCourse } from '../helperCourse.js';

import { expect, test } from './fixtures.js';

function createAudio(duration: number) {
  const audio = Buffer.alloc(44 + 32000 * duration);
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
  return audio;
}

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
  const audio = createAudio(0.25);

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

    await expect(controls.getByRole('slider', { name: 'Seek', exact: true })).toHaveCSS(
      '--pl-audio-player-progress',
      '100%',
    );
    await page.screenshot({ path: test.info().outputPath('completed-player.png') });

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

test('seeks five seconds with compact controls around Play and hides them when seeking is disabled', async ({
  page,
  testCoursePath,
  courseInstance,
}) => {
  const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
  const original = await fs.readFile(questionPath, 'utf8');
  const audioPath = path.join(
    testCoursePath,
    'questions/addNumbers/clientFilesQuestion/seeking-test.wav',
  );
  try {
    await fs.mkdir(path.dirname(audioPath), { recursive: true });
    await fs.writeFile(audioPath, createAudio(20));
    await fs.writeFile(
      questionPath,
      `${original}
        <pl-question-panel>
          <pl-audio-player file-name="seeking-test.wav" max-plays="1" allow-seeking="true" label="Seekable recording" player-name="seekable"></pl-audio-player>
          <pl-audio-player file-name="seeking-test.wav" max-plays="1" label="Locked recording" player-name="locked"></pl-audio-player>
        </pl-question-panel>`,
    );
    await syncCourse(testCoursePath);
    await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
    await page.getByRole('link', { name: 'Homework for automatic test suite' }).click();
    await page.getByRole('link', { name: 'Add two numbers' }).click();

    const controls = page.getByRole('group', { name: 'Seekable recording', exact: true });
    const locked = page.getByRole('group', { name: 'Locked recording', exact: true });
    const forward = controls.getByRole('button', { name: 'Forward 5 seconds', exact: true });
    const backward = controls.getByRole('button', { name: 'Back 5 seconds', exact: true });
    const seek = controls.getByRole('slider', { name: 'Seek', exact: true });
    await expect(forward).toBeEnabled();
    await expect(backward).toBeEnabled();
    await expect(locked.getByRole('button', { name: /5 seconds/ })).toHaveCount(0);
    await expect(locked.getByRole('slider', { name: 'Seek', exact: true })).toBeDisabled();

    await forward.click();
    await expect(seek).toHaveValue('5');
    await backward.press('Enter');
    await expect(seek).toHaveValue('0');
    await backward.click();
    await expect(seek).toHaveValue('0');
    await forward.press('Space');
    await expect(seek).toHaveValue('5');
    await seek.fill('18');
    await forward.click();
    await expect(seek).toHaveValue('20');
    await expect(controls.getByRole('button', { name: 'Play', exact: true })).toBeEnabled();
    await expect(page.getByText('1 play left.', { exact: true })).toHaveCount(2);

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 900 });
      for (const player of [controls, locked]) {
        const layout = await player.evaluate((element) => {
          const play = element.querySelector<HTMLButtonElement>('button[aria-label="Play"]')!;
          const playBounds = play.getBoundingClientRect();
          return {
            playWidth: playBounds.width,
            playHeight: playBounds.height,
            buttons: [...element.querySelectorAll<HTMLButtonElement>('button')]
              .filter((button) => button !== play && !button.hidden)
              .map((button) => {
                const bounds = button.getBoundingClientRect();
                return { width: bounds.width, height: bounds.height };
              }),
          };
        });
        for (const button of layout.buttons) {
          expect(layout.playWidth).toBeGreaterThan(button.width);
          expect(layout.playHeight).toBeGreaterThanOrEqual(button.height);
        }
      }
      for (const button of [backward, forward]) {
        await expect(button).toHaveCSS('border-top-width', '0px');
      }
      const positions = await Promise.all(
        [backward, controls.getByRole('button', { name: 'Play', exact: true }), forward, seek].map(
          (control) => control.boundingBox(),
        ),
      );
      expect(positions[0]!.x).toBeLessThan(positions[1]!.x);
      expect(positions[1]!.x).toBeLessThan(positions[2]!.x);
      expect(positions[2]!.x).toBeLessThan(positions[3]!.x);
      expect(positions[0]!.y + positions[0]!.height / 2).toBeCloseTo(
        positions[3]!.y + positions[3]!.height / 2,
        0,
      );
      await page.screenshot({ path: test.info().outputPath(`seeking-controls-${width}.png`) });
    }
  } finally {
    await fs.writeFile(questionPath, original);
    await fs.rm(audioPath);
    await syncCourse(testCoursePath);
  }
});
