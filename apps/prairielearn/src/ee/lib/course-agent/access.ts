import { type PageAuthzData, makePageAuthzData } from '../../../lib/authz-data-lib.js';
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
  authz_data: Pick<PageAuthzData, 'authn_has_course_permission_view'>;
}

export async function courseAgentEnabled(context: CourseAgentAccessContext): Promise<boolean> {
  return (await getCourseAgentAvailability(context)) === 'enabled';
}

export async function getCourseAgentAvailability(
  context: CourseAgentAccessContext,
): Promise<'hidden' | 'disabled' | 'enabled'> {
  if (
    !isEnterprise() ||
    !config.courseAgentServiceUrl ||
    !config.courseAgentServiceToken ||
    context.course.example_course
  ) {
    return 'hidden';
  }
  // Keep the flag consistent across course and course instance pages.
  const enabled = await features.enabled('course-agent', {
    institution_id: context.institution.id,
    course_id: context.course.id,
    user_id: context.authn_user.id,
  });
  if (!enabled) return 'hidden';
  // Scout uses the authenticated user's own access even when emulating another role.
  if (!context.authz_data.authn_has_course_permission_view) return 'disabled';
  if (context.authn_is_administrator) {
    // Check ownership without the site administrator override or any emulated role.
    const access = await buildCourseAgentOwnerAuthz({
      user: context.authn_user,
      course_id: context.course.id,
    });
    if (!access?.authz_data.has_course_permission_own) return 'hidden';
  }

  return 'enabled';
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
