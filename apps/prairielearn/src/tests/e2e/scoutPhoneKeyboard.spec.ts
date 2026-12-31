import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('Scout stays in view when the phone keyboard opens', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  await expect(scout.getByRole('textbox', { name: 'Message' })).toBeVisible();
  // Safari scrolls the page on the first tap in a field unless focus is already in Scout.
  await expect(scout).toBeFocused();

  // Playwright has no on-screen keyboard, so report the visible height that one would leave.
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport!, 'height', { value: 340 });
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect
    .poll(async () => {
      const box = await scout.getByRole('button', { name: 'Send' }).boundingBox();
      return box!.y + box!.height;
    })
    .toBeLessThanOrEqual(340);
  await expect(scout.getByRole('button', { name: 'Close Scout' })).toBeInViewport();
});
