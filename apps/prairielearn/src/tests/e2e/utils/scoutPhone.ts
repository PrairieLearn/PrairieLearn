import type { User } from '../../../lib/db-types.js';
import { insertCoursePermissionsByUserUid } from '../../../models/course-permissions.js';
import { createTest } from '../fixtures.js';

const uid = 'scout-phone@example.com';

/** Opens a course page on a phone as a course owner who can use Scout. */
export const test = createTest({
  authUid: uid,
  authUin: '333444555',
  authName: 'Scout Phone',
  // Nothing listens here: these tests cover the panel, not replies.
  courseAgentServiceUrl: 'http://127.0.0.1:1',
  courseAgentServiceToken: ['test-token'],
  features: { 'course-agent': true },
}).extend<{ scoutUser: User }>({
  viewport: { width: 390, height: 664 },
  hasTouch: true,
  isMobile: true,
  scoutUser: [
    async ({ page, courseInstance, applyConfigOverrides: _applyConfigOverrides }, use) => {
      const user = await insertCoursePermissionsByUserUid({
        course_id: courseInstance.course_id,
        uid,
        course_role: 'Owner',
        authn_user_id: '1',
      });
      await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
      await use(user);
    },
    { auto: true },
  ],
});
