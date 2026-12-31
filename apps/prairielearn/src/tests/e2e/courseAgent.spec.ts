import { insertCourseAgentConversation } from '../../ee/models/course-agent-conversation.js';
import {
  insertCoursePermissionsByUserUid,
  updateCoursePermissionsRole,
} from '../../models/course-permissions.js';
import { updateCourseColumn } from '../../models/course.js';

import { createTest, expect } from './fixtures.js';

const uid = 'agent-staff@example.com';
const test = createTest({
  authUid: uid,
  authUin: '167820001',
  authName: 'Agent Staff',
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
});

test('Scout opens for Viewers and explains itself to other staff when its flag is on', async ({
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
  await launcher.focus();
  await expect(page.getByRole('tooltip')).toContainText('Viewer course role or higher');
});

test('a chat ends when the course moves to another branch, and its unsent message moves to a new one', async ({
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  const { course_id } = courseInstance;
  const user = await insertCoursePermissionsByUserUid({
    course_id,
    uid,
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  const setCourse = (columnName: 'repository' | 'branch', value: string) =>
    updateCourseColumn({ courseId: course_id, columnName, value, authnUserId: '1' });
  await setCourse('repository', 'git@github.com:PrairieLearn/scout-test.git');
  await setCourse('branch', 'master');
  await insertCourseAgentConversation({
    course_id,
    user_id: user.id,
    agent_conversation_id: crypto.randomUUID(),
    title: 'Old branch',
    source: { repository: 'PrairieLearn/scout-test', branch: 'master' },
  });
  await enableFeatureFlag('course-agent');
  await page.goto(`/pl/course/${course_id}/course_admin/questions`);
  // Change the branch only after the chat's first check, so the notice comes from the next one.
  const firstCheck = page.waitForResponse(/courseAgent\.repositoryChanged/);
  await page.getByRole('button', { name: 'Ask Scout' }).click();
  await firstCheck;
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Fix the typo in question 3');

  await setCourse('branch', 'spring');
  // Returning to the tab checks the course again.
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  const notice = page.getByRole('alert').filter({ hasText: 'repository or branch changed' });
  await expect(notice).toBeVisible();
  await expect(message).toHaveCount(0);

  await notice.getByRole('button', { name: 'New conversation' }).click();
  await expect(message).toHaveValue('Fix the typo in question 3');
  await expect(notice).toHaveCount(0);
});
