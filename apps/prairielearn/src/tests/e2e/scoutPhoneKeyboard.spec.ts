import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('Scout stays in view as the phone keyboard opens and closes', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  const close = scout.getByRole('button', { name: 'Close Scout' });
  const send = scout.getByRole('button', { name: 'Send' });
  await scout.getByRole('textbox', { name: 'Message' }).fill('Write a quiz on fractions');
  const sendBottom = () => send.evaluate((el) => el.getBoundingClientRect().bottom);
  const closedBottom = await sendBottom();

  // Playwright has no on-screen keyboard, so report the visible area that one would leave.
  const setVisibleArea = (area: { height: number; offsetTop: number }) =>
    page.evaluate(({ height, offsetTop }) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop },
      });
      viewport.dispatchEvent(new Event('resize'));
    }, area);

  await setVisibleArea({ height: 340, offsetTop: 120 });
  await expect.poll(sendBottom).toBeLessThanOrEqual(460);
  expect(await close.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(120);

  // Safari can restore the height before it clears the offset.
  await setVisibleArea({ height: 664, offsetTop: 120 });
  await expect.poll(sendBottom).toBe(closedBottom);
});
