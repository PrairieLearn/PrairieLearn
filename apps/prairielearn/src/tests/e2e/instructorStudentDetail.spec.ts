import { getStudentEnrollmentUrl } from '../../lib/client/url.js';
import { getOrCreateUser } from '../utils/auth.js';
import { createEnrollment, selectEnrollments } from '../utils/enrollment-identity.js';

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
    await expect(dialog).toContainText('may be able to rejoin on their own');
    await dialog.getByRole('button', { name: 'Remove student' }).click();

    await expect(page.getByRole('button', { name: 'Re-enroll student' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove student' })).toHaveCount(0);
    const [removed] = await selectEnrollments([enrollment.id]);
    expect(removed.status).toBe('removed');
  });
});
