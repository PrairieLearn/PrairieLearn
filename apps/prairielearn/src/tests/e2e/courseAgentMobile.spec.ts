import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';

import { createTest, expect } from './fixtures.js';

const uid = 'scout-phone@example.com';
const test = createTest({
  authUid: uid,
  authUin: '635425367',
  authName: 'Scout Phone',
  features: { 'course-agent': true },
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
});

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('Scout keeps the course still and the draft above the phone keyboard', async ({
  page,
  courseInstance,
}) => {
  await insertCoursePermissionsByUserUid({
    course_id: courseInstance.course_id,
    uid,
    course_role: 'Owner',
    authn_user_id: '1',
  });
  await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
  const course = page.locator('.app-main-container');
  await page.getByRole('button', { name: 'Ask Scout' }).tap();
  const scout = page.getByRole('dialog', { name: 'Scout' });
  await expect(course).toHaveCSS('overflow-y', 'hidden');
  await scout.getByRole('button', { name: 'Write a new question' }).tap();
  const message = scout.getByRole('textbox', { name: 'Message' });
  await expect(message).toHaveValue('Help me write a new question');
  await expect(message).toBeFocused();

  // The keyboard can move the visible area without changing the layout viewport.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { value: 300, configurable: true });
    viewport.dispatchEvent(new Event('resize'));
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
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { value: 180, configurable: true });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect
    .poll(() => send.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(260);
  await expect(send).toBeInViewport({ ratio: 1 });
  // Chrome with Gboard in landscape can leave only one line above the keyboard.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { value: 42, configurable: true });
    viewport.dispatchEvent(new Event('resize'));
  });
  for (const control of [message, send]) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(80);
    expect(box.y + box.height).toBeLessThanOrEqual(122);
  }
  // Safari can restore the height before resetting the pan offset.
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, 'height');
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => (await close.boundingBox())!.y).toBeLessThan(80);
  await expect(send).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => Reflect.deleteProperty(window.visualViewport!, 'offsetTop'));
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(send).toBeInViewport({ ratio: 1 });
  await close.tap();
  await expect(course).toHaveCSS('overflow-y', 'auto');
});
