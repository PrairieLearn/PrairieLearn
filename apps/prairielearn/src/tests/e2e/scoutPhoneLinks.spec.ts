import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('a new page is not covered by Scout on a phone', async ({ page }) => {
  const scout = page.getByRole('dialog', { name: 'Scout' });
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  await expect(scout).toBeVisible();

  await page.goto(page.url().replace('/questions', '/instances'));
  await expect(page.getByRole('heading', { name: 'Course instances' })).toBeInViewport();
  await expect(scout).toBeHidden();
});

test('opening Scout on a phone leaves the desktop sidebar preference alone', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const saved = page.waitForResponse('**/course_agent/panel_settings');
  await page.getByRole('button', { name: 'Ask Scout' }).click();
  await saved;

  await page.setViewportSize({ width: 390, height: 664 });
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Scout' })).toBeHidden();
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  await page.getByRole('button', { name: 'Close Scout' }).tap();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await expect(page.getByRole('complementary', { name: 'Scout' })).toBeVisible();
});
