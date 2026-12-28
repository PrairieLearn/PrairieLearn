import { loadSqlEquiv, queryRow } from '@prairielearn/postgres';

import { insertManualLti13RosterSyncOperation } from '../../ee/models/lti13-roster-sync-operation.js';
import {
  getCourseInstanceRosterSyncUrl,
  getCourseInstanceStudentsUrl,
} from '../../lib/client/url.js';
import { Lti13CourseInstanceSchema } from '../../lib/db-types.js';
import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';
import { getOrCreateUser } from '../utils/auth.js';
import { createEnrollment } from '../utils/enrollment-identity.js';

import { expect, test } from './fixtures.js';

const sql = loadSqlEquiv(import.meta.url);

test('applies only the changes selected in a roster review', async ({
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('lti13-roster-sync');
  const link = await queryRow(
    sql.insert_lti13_course_instance,
    { course_instance_id: courseInstance.id },
    Lti13CourseInstanceSchema,
  );
  const instructor = await getOrCreateUser({
    uid: 'roster_instructor@example.com',
    name: 'Roster Instructor',
    uin: null,
  });
  await createEnrollment({ courseInstance, status: 'rejected', pendingUin: 'roster-rejected' });
  await createEnrollment({ courseInstance, pendingUid: 'roster_absent@example.com' });
  await insertCoursePermissionsByUserUid({
    course_id: courseInstance.course_id,
    uid: 'roster_ta@example.com',
    course_role: 'Viewer',
    authn_user_id: instructor.id,
  });
  const operation = await insertManualLti13RosterSyncOperation({
    course_instance_id: courseInstance.id,
    lti13_course_instance_id: link.id,
    created_by: instructor.id,
    snapshot: {
      roster: {
        schema_version: 1,
        members: [
          { sub: 'new', uin: 'roster-new', name: 'Roster New', email: null },
          { sub: 'ta', uin: 'roster-ta', name: 'Roster TA', email: 'roster_ta@example.com' },
          { sub: 'rejected', uin: 'roster-rejected', name: 'Roster Rejected', email: null },
        ],
      },
      roster_data: { schema_version: 1, pages: [] },
    },
  });

  await page.goto(getCourseInstanceRosterSyncUrl(courseInstance.id, operation!.id));

  const rowFor = (name: string) => page.getByRole('row').filter({ hasText: name });
  await expect(rowFor('Roster New')).toContainText('Invited');
  await expect(rowFor('Roster Rejected')).toContainText('No change');
  await expect(rowFor('roster_absent@example.com')).toContainText('No change');
  await expect(page.getByText('1 to invite, 0 to remove')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: "they're course staff" })).toContainText(
    'Roster TA',
  );

  await page.getByRole('checkbox', { name: 'Select roster_absent@example.com' }).check();
  await expect(rowFor('roster_absent@example.com')).toContainText('Invitation deleted');

  await page.getByRole('checkbox', { name: 'Select Roster Rejected' }).check();
  await expect(rowFor('Roster Rejected')).toContainText('Invited');
  await expect(page.getByText('2 to invite')).toBeVisible();

  await page.getByRole('checkbox', { name: 'Select Roster New' }).uncheck();
  await expect(rowFor('Roster New')).toContainText('No change');
  await expect(page.getByText('1 to invite')).toBeVisible();

  await page.getByRole('button', { name: 'Apply changes' }).click();

  await expect(page.getByRole('heading', { name: 'Sync complete' })).toBeVisible();
  await expect(page.getByText('1 student invited')).toBeVisible();
  await expect(page.getByText('0 students removed')).toBeVisible();
  await expect(page.getByText('1 invitation deleted')).toBeVisible();

  await page.reload();
  await expect(page.getByText('have already been applied')).toBeVisible();

  await page.goto(`${getCourseInstanceStudentsUrl(courseInstance.id)}?search=roster-rejected`);
  await expect(rowFor('Roster Rejected')).toContainText('Invited');
});

test('is unavailable without the feature flag', async ({ page, courseInstance }) => {
  const response = await page.goto(getCourseInstanceRosterSyncUrl(courseInstance.id));
  expect(response?.status()).toBe(403);
});
