import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';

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

test('a course Viewer can open Scout', async ({ page, courseInstance }) => {
  await insertCoursePermissionsByUserUid({
    course_id: courseInstance.course_id,
    uid,
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
  await page.getByRole('button', { name: 'Ask Scout' }).click();
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
});
