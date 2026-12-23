import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('Scout stays in view as the phone keyboard opens and closes', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  const message = scout.getByRole('textbox', { name: 'Message' });
  const send = scout.getByRole('button', { name: 'Send' });
  await expect(message).toBeVisible();
  // Safari scrolls the page on the first tap in a field unless focus is already in Scout.
  await expect(scout).toBeFocused();

  await message.fill('Write a quiz on fractions');
  const sendBottom = () => send.evaluate((el) => el.getBoundingClientRect().bottom);
  const closedBottom = await sendBottom();

  // Playwright has no on-screen keyboard, so report the visible height that one would leave.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: 340 });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect.poll(sendBottom).toBeLessThanOrEqual(340);
  await expect(scout.getByRole('button', { name: 'Close Scout' })).toBeInViewport();

  // Safari reports the full height only after the keyboard has closed.
  await message.blur();
  await expect.poll(sendBottom).toBe(closedBottom);
});
