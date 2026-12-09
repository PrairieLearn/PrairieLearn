import { ensureInstitutionAdministrator } from '../../ee/models/institution-administrator.js';
import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';
import { selectCourseById } from '../../models/course.js';
import { insertInstitution } from '../../models/institution.js';
import { getOrCreateUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const STAFF_USER = { uid: 'staff-user@other.example.edu', name: 'Staff user', uin: 'staff-user' };
const test = createTest({
  authUid: STAFF_USER.uid,
  authName: STAFF_USER.name,
  authUin: STAFF_USER.uin,
  authEmail: STAFF_USER.uid,
});

test('Staff controls allow institution admins to edit themselves and remove Owners', async ({
  page,
  courseInstance,
}) => {
  const course = await selectCourseById(courseInstance.course_id);
  // The admin's home institution differs from the course's institution.
  await insertInstitution({
    shortName: 'Other',
    longName: 'Other institution',
    displayTimezone: 'UTC',
    uidRegexp: '@other\\.example\\.edu$',
  });
  const user = await getOrCreateUser(STAFF_USER);
  const ownerUid = 'other-owner@example.com';
  for (const uid of [user.uid, ownerUid]) {
    await insertCoursePermissionsByUserUid({
      course_id: course.id,
      uid,
      course_role: 'Owner',
      authn_user_id: '1',
    });
  }
  await page.goto(`/pl/course/${course.id}/course_admin/staff`);
  const ownRow = page.getByRole('row').filter({ hasText: user.uid });
  const ownCheckbox = page.getByRole('checkbox', { name: `Select ${user.uid}`, exact: true });
  const ownerCheckbox = page.getByRole('checkbox', { name: `Select ${ownerUid}`, exact: true });
  const editButton = page.getByRole('button', { name: 'Edit access', exact: true });
  const deleteButton = page.getByRole('button', { name: 'Delete', exact: true });

  await expect(ownRow.getByRole('button', { name: 'Owner', exact: true })).toHaveCount(0);
  await ownCheckbox.check();
  await expect(editButton).toBeDisabled();
  await expect(deleteButton).toBeDisabled();

  await ensureInstitutionAdministrator({
    institution_id: course.institution_id,
    user_id: user.id,
    authn_user_id: '1',
  });
  await page.reload();
  await ownRow.getByRole('button', { name: 'Owner', exact: true }).click();
  await page.getByRole('radio', { name: 'Viewer', exact: true }).check();
  await page.getByRole('button', { name: 'Change access', exact: true }).click();
  await expect(ownRow.getByRole('button', { name: 'Viewer', exact: true })).toBeVisible();

  await ownCheckbox.check();
  await ownerCheckbox.check();
  await deleteButton.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove 2 users' }).click();
  await expect(ownCheckbox).toHaveCount(0);
  await expect(ownerCheckbox).toHaveCount(0);
});

const OWNER_USER = { uid: 'course-owner@example.com', name: 'Course owner', uin: 'course-owner' };
const ownerTest = createTest({
  authUid: OWNER_USER.uid,
  authName: OWNER_USER.name,
  authUin: OWNER_USER.uin,
  authEmail: OWNER_USER.uid,
});

ownerTest('Owners can remove other Owners from the staff', async ({ page, courseInstance }) => {
  const user = await getOrCreateUser(OWNER_USER);
  const ownerUid = 'other-owner@example.com';
  for (const uid of [user.uid, ownerUid]) {
    await insertCoursePermissionsByUserUid({
      course_id: courseInstance.course_id,
      uid,
      course_role: 'Owner',
      authn_user_id: '1',
    });
  }
  await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/staff`);
  const ownCheckbox = page.getByRole('checkbox', { name: `Select ${user.uid}`, exact: true });
  const ownerCheckbox = page.getByRole('checkbox', { name: `Select ${ownerUid}`, exact: true });
  const deleteButton = page.getByRole('button', { name: 'Delete', exact: true });
  await ownCheckbox.check();
  await expect(deleteButton).toBeDisabled();
  await ownerCheckbox.check();
  await expect(deleteButton).toBeEnabled();
  await deleteButton.click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Remove 1 user', exact: true })
    .click();
  await expect(ownerCheckbox).toHaveCount(0);
  await expect(ownCheckbox).toBeVisible();
});

ownerTest(
  'Frozen staff columns leave course access reachable in a narrow viewport',
  async ({ page, courseInstance }) => {
    const owner = await getOrCreateUser(OWNER_USER);
    const viewerUid = 'mobile-staff-viewer@example.com';
    await insertCoursePermissionsByUserUid({
      course_id: courseInstance.course_id,
      uid: owner.uid,
      course_role: 'Owner',
      authn_user_id: '1',
    });
    await insertCoursePermissionsByUserUid({
      course_id: courseInstance.course_id,
      uid: viewerUid,
      course_role: 'Viewer',
      authn_user_id: '1',
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(
      `/pl/course/${courseInstance.course_id}/course_admin/staff?frozen=select,uid,user_name`,
    );
    const nameHeader = page.getByRole('columnheader', { name: /^Name/ });
    await expect(nameHeader).toHaveCSS('position', 'sticky');

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(nameHeader).toHaveCSS('position', 'relative');
    const viewerRole = page
      .getByRole('row')
      .filter({ hasText: viewerUid })
      .getByRole('button', { name: 'Viewer', exact: true });
    await viewerRole.evaluate((button) =>
      button.scrollIntoView({ block: 'nearest', inline: 'center' }),
    );
    await viewerRole.click();
    await expect(page.getByText('Change course content access', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(nameHeader).toHaveCSS('position', 'sticky');
  },
);
