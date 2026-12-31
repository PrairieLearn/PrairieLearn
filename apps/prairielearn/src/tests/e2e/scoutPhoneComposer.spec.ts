import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('Send stays on screen with a long message on a phone', async ({ page }) => {
  // About the space a small phone has left above its keyboard.
  await page.setViewportSize({ width: 375, height: 320 });
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  await scout.getByRole('textbox', { name: 'Message' }).fill('A long message\n'.repeat(20));
  await expect(scout.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
});

test('Return adds a line on a phone', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('First line');
  await message.press('Enter');
  await expect(message).toHaveValue('First line\n');
});

test.describe('on desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

  test('Return sends and Shift+Return adds a line', async ({ page }) => {
    await page.getByRole('button', { name: 'Ask Scout' }).click();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('First line');
    await message.press('Shift+Enter');
    await expect(message).toHaveValue('First line\n');
    const sent = page.waitForRequest('**/courseAgent.create*');
    await message.press('Enter');
    await sent;
  });
});
