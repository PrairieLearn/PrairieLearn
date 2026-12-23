import type { CourseRole, InstructorCourseInstanceRole } from '../../../lib/authz-data-lib.js';

type ToolPermissions =
  | { courseRole: CourseRole; courseInstanceRole?: never }
  | { courseRole?: CourseRole; courseInstanceRole: InstructorCourseInstanceRole };

/**
 * Adds a sentence such as "Requires course Editor or higher." to the description an agent sees.
 * Pass the roles that the permission check uses, so that the sentence matches what is enforced.
 */
export function describeWithPermissions(
  description: string,
  { courseRole, courseInstanceRole }: ToolPermissions,
) {
  const requirements = [];
  if (courseRole) {
    requirements.push(`course ${courseRole}${courseRole === 'Owner' ? '' : ' or higher'}`);
  }
  if (courseInstanceRole) {
    const minimum = courseInstanceRole === 'Student Data Editor' ? '' : ' or higher';
    requirements.push(`${courseInstanceRole}${minimum} in the target course instance`);
  }
  return `${description} Requires ${requirements.join(' and ')}.`;
}
