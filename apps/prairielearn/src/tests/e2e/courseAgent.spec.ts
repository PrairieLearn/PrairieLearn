import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
  updateCoursePermissionsRole,
} from '../../models/course-permissions.js';

import { createTest, expect } from './fixtures.js';

const uid = 'agent-staff@example.com';
const test = createTest({
  authUid: uid,
  authUin: '167820001',
  authName: 'Agent Staff',
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
  features: { 'course-agent': true },
});

test('Scout requires course Viewer access even with student data access', async ({
  page,
  courseInstance,
}) => {
  const course_id = courseInstance.course_id;
  const user = await insertCoursePermissionsByUserUid({
    course_id,
    uid,
    course_role: 'Editor',
    authn_user_id: '1',
  });
  const permissions = { course_id, user_id: user.id, authn_user_id: '1' };
  const questions = `/pl/course/${course_id}/course_admin/questions`;
  const assessments = `/pl/course_instance/${courseInstance.id}/instructor/instance_admin/assessments`;
  const open = page.getByRole('button', { name: 'Ask Scout' });
  const message = page.getByRole('textbox', { name: 'Message' });
  for (const course_role of ['Editor', 'Viewer'] as const) {
    await updateCoursePermissionsRole({ ...permissions, course_role });
    await page.goto(questions);
    await expect(open).toBeVisible();
    if ((await open.getAttribute('aria-expanded')) !== 'true') await open.click();
    await expect(message).toBeVisible();
  }
  await insertCourseInstancePermissions({
    ...permissions,
    course_instance_id: courseInstance.id,
    course_instance_role: 'Student Data Viewer',
  });
  await updateCoursePermissionsRole({ ...permissions, course_role: 'Previewer' });
  const response = await page.goto(assessments);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(assessments);
  await expect(open).toHaveCount(0);
});
