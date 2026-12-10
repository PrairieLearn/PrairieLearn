import { HttpStatusError } from '@prairielearn/error';

import {
  CoursePageAuthzDataSchema,
  type Role,
  hasRole,
  makePageAuthzData,
} from '../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../lib/authz-data.js';
import { features } from '../../lib/features/index.js';
import { selectUserById } from '../../models/user.js';

import type { McpAuth } from './auth.js';

/**
 * Checks that a connected agent may act in a course with the user's own access there right now,
 * and returns that access. The role is looked up on every call, so removing someone from a course
 * ends their agent's access at once. Course-level staff access (`course_role !== 'None'`) is
 * intentionally required here, matching `/pl/course/:course_id/*` and the embedded course agent
 * (course-instance-only staff without a course role are refused). Global administrator rights
 * never apply, while institution administrators intentionally retain Owner access to their
 * institution's courses (matching PrairieLearn pages and the embedded course agent). Without
 * `requiredRole`, any course-level staff access will do, and the caller checks what it needs.
 */
export async function authorizeMcpCourse({
  auth,
  course_id,
  requiredRole,
}: {
  auth: McpAuth;
  course_id: string;
  requiredRole?: Role[];
}) {
  if (auth.ip === null) {
    throw new HttpStatusError(403, 'PrairieLearn could not determine the request IP address.');
  }
  const user = await selectUserById(auth.user_id);
  const { authzData, course } = await constructCourseOrInstanceContext({
    user,
    course_id,
    course_instance_id: null,
    ip: auth.ip,
    req_date: new Date(),
    // Disables global administrator elevation only; institution administrators intentionally
    // retain Owner access to their institution's courses.
    is_administrator: false,
  });
  if (authzData === null || course.example_course) {
    throw new HttpStatusError(403, `The user does not have access to course ${course_id}.`);
  }
  // A student who is staff in another course could otherwise bring course content into an exam.
  if (authzData.mode !== 'Public') {
    throw new HttpStatusError(403, 'PrairieLearn cannot be used through an agent during an exam.');
  }
  const enabled = await features.enabled('mcp-server', {
    institution_id: course.institution_id,
    course_id: course.id,
    user_id: user.id,
  });
  if (!enabled) {
    throw new HttpStatusError(403, `AI agent connections are not enabled for course ${course_id}.`);
  }
  if (requiredRole && !hasRole(authzData, requiredRole)) {
    throw new HttpStatusError(
      403,
      `The user needs ${requiredRole.join(' or ')} access to course ${course_id} for this, which they do not have. A course Owner can grant it on the course's Staff page.`,
    );
  }
  // With no course instance, this is always course-level access.
  const pageAuthzData = makePageAuthzData({ authzData, is_administrator: false });
  return { course, authzData: CoursePageAuthzDataSchema.parse(pageAuthzData) };
}
