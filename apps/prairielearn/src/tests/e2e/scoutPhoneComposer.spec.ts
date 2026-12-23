import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test('Send stays on screen with a long draft and ten files on a phone', async ({ page }) => {
  // About the space a small phone has left above its keyboard.
  await page.setViewportSize({ width: 375, height: 320 });
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });

  const chooser = page.waitForEvent('filechooser');
  await scout.getByRole('button', { name: 'Attach files' }).tap();
  await (
    await chooser
  ).setFiles(
    Array.from({ length: 10 }, (_, i) => ({
      name: `notes-${i + 1}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('notes'),
    })),
  );
  await scout.getByRole('textbox', { name: 'Message' }).fill('A long draft\n'.repeat(20));

  await expect(scout.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
  await expect(scout.getByRole('textbox', { name: 'Message' })).toBeInViewport({ ratio: 1 });
});

test('Return adds a line instead of sending on a phone', async ({ page }) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const message = page
    .getByRole('dialog', { name: 'Scout' })
    .getByRole('textbox', { name: 'Message' });
  await message.fill('First line');
  await message.press('Enter');
  await message.pressSequentially('Second line');
  await expect(message).toHaveValue('First line\nSecond line');
});
