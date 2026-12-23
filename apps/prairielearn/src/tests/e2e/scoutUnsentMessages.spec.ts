import { insertCourseAgentConversation } from '../../ee/models/course-agent-conversation.js';

import { expect } from './fixtures.js';
import { test } from './utils/scoutPhone.js';

test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

test('unsent messages survive switching conversations and closing Scout', async ({
  page,
  courseInstance,
  scoutUser,
}) => {
  await insertCourseAgentConversation({
    course_id: courseInstance.course_id,
    user_id: scoutUser.id,
    agent_conversation_id: crypto.randomUUID(),
    title: 'Fractions quiz',
  });
  await page.getByRole('button', { name: 'Ask Scout' }).click();
  const scout = page.getByRole('complementary', { name: 'Scout' });
  const message = scout.getByRole('textbox', { name: 'Message' });

  await message.fill('Add a harder question');
  const chooser = page.waitForEvent('filechooser');
  await scout.getByRole('button', { name: 'Attach files' }).click();
  await (
    await chooser
  ).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });

  await scout.getByRole('button', { name: 'New conversation' }).click();
  await expect(message).toHaveValue('');
  await message.fill('Make a quiz on decimals');
  await expect(scout.getByRole('button', { name: 'New conversation' })).toBeDisabled();

  await scout.getByRole('button', { name: 'Chat history' }).click();
  await scout.getByRole('button', { name: 'Fractions quiz' }).click();
  await expect(message).toHaveValue('Add a harder question');
  await expect(scout.getByRole('button', { name: 'Remove notes.txt' })).toBeAttached();

  await scout.getByRole('button', { name: 'Close Scout' }).click();
  await page.getByRole('button', { name: 'Ask Scout' }).click();
  await expect(message).toHaveValue('Add a harder question');
  await expect(scout.getByRole('button', { name: 'Remove notes.txt' })).toBeAttached();
  await message.focus();
  await page.keyboard.type(' please');
  await expect(message).toHaveValue('Add a harder question please');

  await scout.getByRole('button', { name: 'New conversation' }).click();
  await expect(message).toHaveValue('Make a quiz on decimals');
});
