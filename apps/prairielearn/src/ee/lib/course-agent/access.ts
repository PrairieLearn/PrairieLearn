import { config } from '../../../lib/config.js';
import type { Course, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectCoursePermissionForUser } from '../../../models/course-permissions.js';

interface CourseAgentAccessContext {
  course: Course;
  institution: Institution;
  authn_user: User;
  /** Whether administrator access is on for the authenticated user. */
  authn_is_administrator: boolean;
  authz_data: {
    has_course_permission_own: boolean;
    authn_has_course_permission_own: boolean;
    is_institution_administrator: boolean;
  };
}

/**
 * Whether the current user may use the course agent in this course. Only
 * course owners have access, and conversations belong to the authenticated
 * user (not an emulated one). Administrator access does not count, since the
 * course agent never uses it; institution administrators are owners of their
 * institution's courses.
 */
export async function courseAgentEnabled(context: CourseAgentAccessContext): Promise<boolean> {
  if (!isEnterprise()) return false;
  if (!config.courseAgentServiceUrl || !config.courseAgentServiceToken) return false;
  if (context.course.example_course) return false;
  if (!context.authz_data.has_course_permission_own) return false;
  if (!context.authz_data.authn_has_course_permission_own) return false;
  if (
    context.authn_is_administrator &&
    !context.authz_data.is_institution_administrator &&
    (await selectCoursePermissionForUser({
      course_id: context.course.id,
      user_id: context.authn_user.id,
    })) !== 'Owner'
  ) {
    return false;
  }

  // Pass an explicit context (no course instance) so the flag resolves the
  // same way on course and course instance pages.
  return await features.enabled('course-agent', {
    institution_id: context.institution.id,
    course_id: context.course.id,
    user_id: context.authn_user.id,
  });
}
