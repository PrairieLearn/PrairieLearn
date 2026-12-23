import {
  type PageAuthzData,
  calculateCourseRolePermissions,
  makePageAuthzData,
} from '../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { isEnterprise } from '../../../lib/license.js';

interface CourseAgentAccessContext {
  course: Course;
  institution: Institution;
  authn_user: User;
  /** Whether administrator access is on for the authenticated user. */
  authn_is_administrator: boolean;
  authz_data: Pick<PageAuthzData, 'authn_course_role'>;
}

export async function courseAgentEnabled(context: CourseAgentAccessContext): Promise<boolean> {
  return (await getCourseAgentAvailability(context)).status === 'enabled';
}

export async function getCourseAgentAvailability(
  context: CourseAgentAccessContext,
): Promise<
  | { status: 'hidden' | 'disabled' }
  | { status: 'enabled'; permissions: ReturnType<typeof calculateCourseRolePermissions> }
> {
  if (
    !isEnterprise() ||
    !config.courseAgentServiceUrl ||
    !config.courseAgentServiceToken ||
    context.course.example_course
  ) {
    return { status: 'hidden' };
  }
  // Keep the flag consistent across course and course instance pages.
  const enabled = await features.enabled('course-agent', {
    institution_id: context.institution.id,
    course_id: context.course.id,
    user_id: context.authn_user.id,
  });
  if (!enabled) return { status: 'hidden' };
  // Scout always acts as the signed-in user, without emulation or site admin privileges.
  const role = context.authn_is_administrator
    ? ((
        await buildCourseAgentOwnerAuthz({
          user: context.authn_user,
          course_id: context.course.id,
        })
      )?.authz_data.course_role ?? 'None')
    : context.authz_data.authn_course_role;
  const permissions = calculateCourseRolePermissions(role);
  return permissions.has_course_permission_view
    ? { status: 'enabled', permissions }
    : { status: 'disabled' };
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
