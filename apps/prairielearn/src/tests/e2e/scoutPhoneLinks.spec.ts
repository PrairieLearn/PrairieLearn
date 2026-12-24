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
