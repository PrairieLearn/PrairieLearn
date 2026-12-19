import type { Page } from '@playwright/test';

import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';

import { createTest, expect } from './fixtures.js';

const uid = 'scout-mobile@example.com';
const test = createTest({
  authUid: uid,
  authUin: '333444555',
  authName: 'Scout Mobile',
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
  features: { 'course-agent': true },
});

test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });

test.beforeEach(async ({ page, courseInstance }) => {
  await insertCoursePermissionsByUserUid({
    course_id: courseInstance.course_id,
    uid,
    course_role: 'Owner',
    authn_user_id: '1',
  });
  await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
});

function setVisibleHeight(page: Page, height: number | null) {
  return page.evaluate((height) => {
    const viewport = window.visualViewport!;
    if (height === null) {
      Reflect.deleteProperty(viewport, 'height');
    } else {
      Object.defineProperty(viewport, 'height', { value: height, configurable: true });
    }
    viewport.dispatchEvent(new Event('resize'));
  }, height);
}

test('Scout stays closed on mobile navigation without changing the desktop preference', async ({
  page,
}) => {
  const launcher = page.getByRole('button', { name: 'Ask Scout' });
  const dialog = page.getByRole('dialog', { name: 'Scout' });
  await page.setViewportSize({ width: 1280, height: 800 });
  const saved = page.waitForResponse('**/course_agent/panel_settings');
  await launcher.tap();
  await saved;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await launcher.tap();
  await expect(dialog).toBeFocused();
  await dialog.getByRole('button', { name: 'Chat history' }).tap();
  await expect(dialog.getByText('No conversations yet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog.getByText('No conversations yet')).toBeHidden();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await launcher.tap();
  await expect(dialog).toBeVisible();
  await page.reload();
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await expect(page.getByRole('complementary', { name: 'Scout' })).toBeVisible();
});

test('the keyboard and rotation leave the draft, Send and Close reachable with ten files', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Scout' });
  const message = dialog.getByRole('textbox', { name: 'Message' });
  const send = dialog.getByRole('button', { name: 'Send' });
  const close = dialog.getByRole('button', { name: 'Close Scout' });
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Attach files' }).tap();
  const files = await chooser;
  await files.setFiles(
    Array.from({ length: 10 }, (_, i) => ({
      name: `notes-${i}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('Notes'),
    })),
  );
  await message.fill('Keep this text');
  await dialog.getByRole('button', { name: 'Write a new question' }).tap();
  await expect(message).toHaveValue('Keep this text\nHelp me write a new question');
  await expect(dialog.getByRole('button', { name: 'New conversation' })).toBeDisabled();
  await message.fill('Long draft\n'.repeat(17));
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(send).toBeEnabled();
  await page.setViewportSize({ width: 768, height: 650 });
  await expect(dialog).toBeVisible();
  await expect(send).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(dialog).toBeVisible();
  await expect(send).toBeInViewport({ ratio: 1 });

  // A software keyboard can shift the visible screen without resizing the layout viewport.
  await setVisibleHeight(page, 180);
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'offsetTop', { value: 100 });
    viewport.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(async () => (await close.boundingBox())!.y).toBeGreaterThanOrEqual(100);
  await expect.poll(async () => (await message.boundingBox())!.y).toBeGreaterThanOrEqual(100);
  await expect
    .poll(async () => {
      const box = (await send.boundingBox())!;
      return box.y + box.height;
    })
    .toBeLessThanOrEqual(280);

  // The attachment strip must not force the input onto a separate row above Send.
  await setVisibleHeight(page, 42);
  for (const control of [message, send]) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(100);
    expect(box.y + box.height).toBeLessThanOrEqual(142);
  }
});

test('drafts survive closing Scout and stay with their conversation', async ({ page }) => {
  const conversations = ['First thread', 'Second thread'].map((title, index) => ({
    id: String(index + 1),
    title,
    created_at: new Date().toISOString(),
  }));
  await page.route('**/courseAgent.list**', (route) =>
    route.fulfill({ json: { result: { data: { json: conversations } } } }),
  );
  // A draft is local even before the agent connects.
  await page.routeWebSocket('**/course_agent/**', () => {});
  const launcher = page.getByRole('button', { name: 'Ask Scout' });
  const dialog = page.getByRole('dialog', { name: 'Scout' });
  const message = dialog.getByRole('textbox', { name: 'Message' });
  const history = dialog.getByRole('button', { name: 'Chat history' });
  const file = dialog.getByRole('button', { name: 'Remove notes.txt' });
  await launcher.tap();
  await expect(dialog.getByText('First thread')).toBeVisible();
  await message.fill('Draft for the first thread');
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Attach files' }).tap();
  const files = await chooser;
  await files.setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Notes') });
  await expect(file).toBeVisible();
  await dialog.getByRole('button', { name: 'Close Scout' }).tap();
  await launcher.tap();
  await expect(message).toHaveValue('Draft for the first thread');
  await expect(file).toBeVisible();
  await history.tap();
  await dialog.getByRole('button', { name: 'Second thread' }).tap();
  await expect(message).toHaveValue('');
  await expect(file).toHaveCount(0);
  await history.tap();
  await dialog.getByRole('button', { name: 'First thread' }).tap();
  await expect(message).toHaveValue('Draft for the first thread');
  await expect(file).toBeVisible();
});

test('Scout keeps the course still and the draft above the phone keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const course = page.locator('.app-main-container');
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  await expect(course).toHaveCSS('overflow-y', 'hidden');
  const message = scout.getByRole('textbox', { name: 'Message' });
  const greeting = scout.getByRole('heading', { name: 'What can I help with?' });
  await expect(greeting).toBeInViewport({ ratio: 1 });
  const initialGreeting = await greeting.boundingBox();
  await message.tap();
  await setVisibleHeight(page, 420);
  await expect(greeting).toBeInViewport({ ratio: 1 });
  await greeting.tap();
  await expect(message).not.toBeFocused();
  await setVisibleHeight(page, null);
  await expect.poll(() => greeting.boundingBox()).toEqual(initialGreeting);
  await expect(scout.getByText('Ask Scout anything about')).toBeInViewport();

  await scout.getByRole('button', { name: 'Write a new question' }).tap();
  await expect(message).toHaveValue('Help me write a new question');
  await expect(message).toBeFocused();

  // The keyboard can move the visible area without changing the layout viewport.
  await setVisibleHeight(page, 300);
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'offsetTop', { value: 80, configurable: true });
    viewport.dispatchEvent(new Event('scroll'));
  });
  await message.fill('A long draft\n'.repeat(15));
  const send = scout.getByRole('button', { name: 'Send' });
  // The modal must still cover the course between keyboard animation frames.
  await expect.poll(() => scout.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  const close = scout.getByRole('button', { name: 'Close Scout' });
  await expect.poll(async () => (await close.boundingBox())!.y).toBeGreaterThanOrEqual(80);
  await expect
    .poll(() => send.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(380);
  await setVisibleHeight(page, 180);
  await expect
    .poll(() => send.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(260);
  await expect(send).toBeInViewport({ ratio: 1 });
  // Chrome with Gboard in landscape can leave only one line above the keyboard.
  await setVisibleHeight(page, 42);
  for (const control of [message, send]) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(80);
    expect(box.y + box.height).toBeLessThanOrEqual(122);
  }
  // Safari can restore the height before resetting the pan offset.
  await setVisibleHeight(page, null);
  await expect.poll(async () => (await close.boundingBox())!.y).toBeLessThan(80);
  await expect(send).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => Reflect.deleteProperty(window.visualViewport!, 'offsetTop'));
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(send).toBeInViewport({ ratio: 1 });
  await close.tap();
  await expect(course).toHaveCSS('overflow-y', 'auto');
});
