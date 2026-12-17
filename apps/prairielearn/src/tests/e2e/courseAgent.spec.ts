import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
  updateCourseInstancePermissionsRole,
  updateCoursePermissionsRole,
} from '../../models/course-permissions.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { getOrCreateUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const uid = 'agent-staff@example.com';
const test = createTest({
  authUid: uid,
  authUin: '222222222',
  authName: 'Agent Staff',
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
  features: { 'course-agent': true },
});

test('Scout follows course roles, effective role and separate student data permissions', async ({
  page,
  courseInstance,
}, testInfo) => {
  const course_id = courseInstance.course_id;
  const user = await insertCoursePermissionsByUserUid({
    course_id,
    uid,
    course_role: 'Owner',
    authn_user_id: '1',
  });
  const permissions = { course_id, user_id: user.id, authn_user_id: '1' };
  const questions = `/pl/course/${course_id}/course_admin/questions`;
  const assessments = `/pl/course_instance/${courseInstance.id}/instructor/instance_admin/assessments`;
  const open = page.getByRole('button', { name: 'Ask Scout' });
  const message = page.getByRole('textbox', { name: 'Message' });
  const mode = page.getByRole('button', { name: /Approval mode/ });
  async function visit(url: string) {
    const response = await page.goto(url);
    expect(response?.status()).toBe(200);
    await expect(page).toHaveURL(url);
  }

  async function checkPanel(label: string, canEdit: boolean) {
    if ((await open.getAttribute('aria-expanded')) !== 'true') await open.click();
    await expect(message).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(label, { exact: true })).toBeVisible();
    await expect(mode).toHaveCount(canEdit ? 1 : 0);
  }

  await visit(questions);
  await expect(page.getByRole('button', { name: 'Ask Scout' })).toBeVisible();
  await visit(`/pl/course/${course_id}/effectiveUser`);
  await page.getByLabel('Change effective course role to:').selectOption('Editor');
  await page.getByRole('button', { name: 'Change course role' }).click();
  await expect(open).toHaveCount(0);
  await page.getByRole('button', { name: 'Reset to these values' }).click();
  await expect(page.getByRole('button', { name: 'Ask Scout' })).toBeVisible();
  await visit(assessments);
  await checkPanel('Can edit course files', true);
  for (const course_role of ['Editor', 'Viewer', 'Previewer'] as const) {
    await updateCoursePermissionsRole({ ...permissions, course_role });
    await visit(assessments);
    await checkPanel(
      course_role === 'Editor'
        ? 'Can edit course files'
        : course_role === 'Viewer'
          ? 'Read-only course files'
          : 'Course preview',
      course_role === 'Editor',
    );
    if (process.env.CAPTURE_SCREENSHOTS) {
      await page.screenshot({ path: testInfo.outputPath(course_role + '.png') });
    }
    await visit(questions);
    await expect(open).toBeVisible();
  }
  await insertCourseInstancePermissions({
    ...permissions,
    course_instance_id: courseInstance.id,
    course_instance_role: 'Student Data Viewer',
  });
  await updateCoursePermissionsRole({ ...permissions, course_role: 'None' });
  await visit(assessments);
  await checkPanel('Data analysis · Student data', false);
  await page.getByText('Data analysis · Student data').click();
  await expect(page.getByText('Sp15 · Can view student data')).toBeVisible();
  await expect(page.getByText('Help me adjust a student’s assessment time limit')).toHaveCount(0);
  await updateCourseInstancePermissionsRole({
    ...permissions,
    course_instance_id: courseInstance.id,
    course_instance_role: 'Student Data Editor',
  });
  await visit(assessments);
  await checkPanel('Data analysis · Student data', false);
  await page.getByText('Data analysis · Student data').click();
  await expect(page.getByText('Sp15 · Can edit student data')).toBeVisible();
  await expect(page.getByText('Help me adjust a student’s assessment time limit')).toBeVisible();
  await expect(page.getByText('Plot the distribution of exam scores')).toBeVisible();
  if (process.env.CAPTURE_SCREENSHOTS) {
    await page.screenshot({ path: testInfo.outputPath('data.png') });
  }
  await updateCoursePermissionsRole({ ...permissions, course_role: 'Editor' });
  await visit(assessments);
  await checkPanel('Can edit course files · Student data', true);
});

test('enrolled students see no course agent on assessments', async ({
  page,
  baseURL,
  courseInstance,
}) => {
  const student = await getOrCreateUser({
    uid: 'student@example.com',
    name: 'Student User',
    uin: '000000001',
  });
  await ensureUncheckedEnrollment({
    userId: student.id,
    courseInstance,
    authzData: dangerousFullSystemAuthz(),
    requiredRole: ['System'],
    actionDetail: 'implicit_joined',
  });
  await page.context().addCookies([{ name: 'pl_test_user', value: 'test_student', url: baseURL }]);
  const url = `/pl/course_instance/${courseInstance.id}/assessments`;
  expect((await page.goto(url))?.status()).toBe(200);
  await expect(page).toHaveURL(url);
  await expect(page.getByRole('button', { name: 'Ask Scout', includeHidden: true })).toHaveCount(0);
});
