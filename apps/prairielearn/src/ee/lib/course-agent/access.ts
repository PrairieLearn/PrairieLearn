import { type PageAuthzData, makePageAuthzData } from '../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectCoursePermissionForUser } from '../../../models/course-permissions.js';

interface CourseAgentAccessContext {
  course: Course;
  institution: Institution;
  authn_user: User;
  /** Whether administrator access is on for the authenticated user. */
  authn_is_administrator: boolean;
  authz_data: Pick<
    PageAuthzData,
    | 'has_course_permission_view'
    | 'authn_has_course_permission_view'
    | 'course_role'
    | 'authn_course_role'
    | 'is_institution_administrator'
  > & { user: { id: string } };
}

/**
 * Whether the current user may use the course agent in this course. Only
 * course viewers and above have access, and conversations belong to the authenticated
 * user (not an emulated one). Administrator access does not count, since the
 * course agent never uses it; institution administrators are owners of their
 * institution's courses.
 */
export async function courseAgentEnabled(context: CourseAgentAccessContext): Promise<boolean> {
  if (!isEnterprise()) return false;
  if (!config.courseAgentServiceUrl || !config.courseAgentServiceToken) return false;
  if (context.course.example_course) return false;
  if (
    context.authz_data.user.id !== context.authn_user.id ||
    context.authz_data.course_role !== context.authz_data.authn_course_role
  ) {
    return false;
  }
  if (!context.authz_data.has_course_permission_view) return false;
  if (!context.authz_data.authn_has_course_permission_view) return false;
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

/**
 * A conversation owner's roles in its course, or in one of the course's instances, as their pages
 * would get them, for work PrairieLearn does without their browser session. Administrator access
 * never applies to the course agent, and with no request there is no IP address to derive exam
 * mode from. Null if they no longer have access.
 */
export async function buildCourseAgentOwnerAuthz({
  user,
  course_id,
  course_instance_id = null,
}: {
  user: User;
  course_id: string;
  course_instance_id?: string | null;
}) {
  const { authzData, course, institution } = await constructCourseOrInstanceContext({
    user,
    course_id,
    course_instance_id,
    ip: null,
    req_date: new Date(),
    is_administrator: false,
    overrides: { mode: 'Public' },
  });
  if (!authzData) return null;
  return {
    course,
    institution,
    authz_data: makePageAuthzData({ authzData, is_administrator: false }),
  };
}

/** A conversation stays pinned to its original source even if an Owner repoints the course. */
export function matchesCourseRepository(
  course: Pick<Course, 'repository' | 'branch'>,
  source: { repository: string; branch: string },
) {
  const repository = parseGithubRepository(course.repository ?? '');
  return (
    repository !== null &&
    `${repository.owner}/${repository.repo}` === source.repository &&
    course.branch === source.branch
  );
}
