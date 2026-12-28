import { getStudentEnrollmentUrl } from '../../lib/client/url.js';
import { getOrCreateUser } from '../utils/auth.js';
import { createEnrollment } from '../utils/enrollment-identity.js';

import { expect, test } from './fixtures.js';

test.describe('Instructor student detail', () => {
  test('can remove a joined student', async ({ page, courseInstance }) => {
    const student = await getOrCreateUser({
      uid: 'detail_remove@test.com',
      name: 'Detail Remove',
      uin: null,
    });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'joined',
      firstJoinedAt: new Date(),
    });

    await page.goto(getStudentEnrollmentUrl(courseInstance.id, enrollment.id));
    await page.getByRole('button', { name: 'Remove student' }).click();

    const dialog = page.getByRole('dialog', { name: 'Confirm remove student' });
    await expect(dialog).toContainText("can rejoin if they're eligible for self-enrollment");
    await dialog.getByRole('button', { name: 'Remove student' }).click();

    await expect(page.getByText('Removed', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Re-enroll student' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove student' })).toHaveCount(0);
  });

  test('can block, unblock and invite a student who left', async ({ page, courseInstance }) => {
    const student = await getOrCreateUser({
      uid: 'detail_block@test.com',
      name: 'Detail Block',
      uin: null,
    });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: student.id,
      status: 'left',
      firstJoinedAt: new Date(),
    });

    await page.goto(getStudentEnrollmentUrl(courseInstance.id, enrollment.id));
    await page.getByRole('button', { name: 'Block student' }).click();

    const dialog = page.getByRole('dialog', { name: 'Confirm block student' });
    await expect(dialog).toContainText('will not be able to join this course instance');
    await dialog.getByRole('button', { name: 'Block student' }).click();

    await expect(page.getByText('Blocked', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Re-enroll student' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Block student', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Unblock student' }).click();

    await expect(page.getByText('Removed', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Re-enroll student' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Unblock student' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Invite student' }).click();

    await expect(page.getByText('Invited', { exact: true })).toBeVisible();
  });
});
