import { expect, test } from './fixtures.js';

test('enrollment code fields identify each part and describe validation errors', async ({
  page,
}) => {
  await page.goto('/pl/?join=true');
  const group = page.getByRole('group', { name: 'Enrollment code' });
  const parts = group.getByRole('textbox');
  await expect(parts).toHaveCount(3);
  await page.getByRole('button', { name: 'Join course', exact: true }).click();
  for (let i = 0; i < 3; i++) {
    await expect(parts.nth(i)).toHaveAccessibleName(`Part ${i + 1} of 3`);
    await expect(parts.nth(i)).toHaveAccessibleDescription(
      'Code must be 10 alphanumeric characters',
    );
  }
  await parts.first().fill('ABC');
  await expect(parts.nth(1)).toBeFocused();
  await parts.nth(1).fill('DEF');
  await expect(parts.last()).toBeFocused();
});
