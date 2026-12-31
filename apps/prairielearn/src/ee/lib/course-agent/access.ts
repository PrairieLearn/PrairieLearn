import {
  type PageAuthzData,
  calculateCourseRolePermissions,
  makePageAuthzData,
} from '../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, CourseAgentConversation, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { parseGithubRepository } from '../../../lib/github-utils.js';
import { isEnterprise } from '../../../lib/license.js';

export const INSUFFICIENT_COURSE_ROLE_MESSAGE =
  'Your course role is insufficient. Scout requires the Viewer role or higher.';

interface CourseAgentAccessContext {
  course: Course;
  institution: Institution;
  authn_user: User;
  /** Whether administrator access is on for the authenticated user. */
  authn_is_administrator: boolean;
  authz_data: Pick<PageAuthzData, 'authn_course_role'>;
}

/** Whether Scout is on for this course and the signed-in user's role is Viewer or higher. */
export async function courseAgentEnabled(context: CourseAgentAccessContext): Promise<boolean> {
  return (await getCourseAgentPermissions(context))?.has_course_permission_view ?? false;
}

/**
 * The signed-in user's own permissions in this course, or null if Scout is off for the course.
 * Ignores site administrator access and any other user or role they are viewing the course as.
 */
export async function getCourseAgentPermissions(context: CourseAgentAccessContext) {
  if (!isEnterprise()) return null;
  if (!config.courseAgentServiceUrl || !config.courseAgentServiceToken) return null;
  if (context.course.example_course) return null;

  // Pass an explicit context (no course instance) so the flag resolves the
  // same way on course and course instance pages.
  const enabled = await features.enabled('course-agent', {
    institution_id: context.institution.id,
    course_id: context.course.id,
    user_id: context.authn_user.id,
  });
  if (!enabled) return null;

  if (!context.authn_is_administrator) {
    return calculateCourseRolePermissions(context.authz_data.authn_course_role);
  }
  const owner = await buildCourseAgentOwnerAuthz({
    user: context.authn_user,
    course_id: context.course.id,
  });
  return calculateCourseRolePermissions(owner?.authz_data.course_role ?? 'None');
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
    authn_user: user,
    authn_is_administrator: false,
    authz_data: makePageAuthzData({ authzData, is_administrator: false }),
  };
}

/** Whether the course still uses this repository and branch. */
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

/** Whether the course's repository or branch changed since the conversation started. */
export function courseRepositoryChanged(
  course: Pick<Course, 'repository' | 'branch'>,
  { repository, branch }: Pick<CourseAgentConversation, 'repository' | 'branch'>,
) {
  // Nothing is saved for a course's local files, or for conversations from before it was saved.
  if (repository === null || branch === null) return false;
  return !matchesCourseRepository(course, { repository, branch });
}
