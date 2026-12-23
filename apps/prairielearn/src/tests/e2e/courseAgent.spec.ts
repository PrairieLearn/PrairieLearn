import {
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
});

test('Scout respects the feature flag and changes to staff access', async ({
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  const user = await insertCoursePermissionsByUserUid({
    course_id: courseInstance.course_id,
    uid,
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
  const launcher = page.getByRole('button', { name: 'Ask Scout' });
  await expect(launcher).toHaveCount(0);
  await enableFeatureFlag('course-agent');
  await page.reload();
  await launcher.click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();

  await updateCoursePermissionsRole({
    course_id: courseInstance.course_id,
    user_id: user.id,
    course_role: 'Previewer',
    authn_user_id: '1',
  });
  await page.reload();
  await expect(launcher).toBeDisabled();
  await launcher.hover();
  await expect(page.getByRole('tooltip')).toContainText('Viewer course role or higher');
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveCount(0);

  await updateCoursePermissionsRole({
    course_id: courseInstance.course_id,
    user_id: user.id,
    course_role: 'Editor',
    authn_user_id: '1',
  });
  await page.reload();
  await expect(launcher).toBeEnabled();
});
