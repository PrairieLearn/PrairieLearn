import type { CourseRole, InstructorCourseInstanceRole } from '../../../lib/authz-data-lib.js';

type ToolPermissions =
  | { courseRole: CourseRole; courseInstanceRole?: never }
  | { courseRole?: CourseRole; courseInstanceRole: InstructorCourseInstanceRole };

// Both lists go from the lowest role to the highest.
const COURSE_ROLES: CourseRole[] = ['Previewer', 'Viewer', 'Editor', 'Owner'];
const COURSE_INSTANCE_ROLES: InstructorCourseInstanceRole[] = [
  'Student Data Viewer',
  'Student Data Editor',
];

const roleList = new Intl.ListFormat('en', { type: 'disjunction' });

/** Lists `minimum` and every role above it, such as "Editor or Owner". */
function listAcceptedRoles<Role extends string>(roles: Role[], minimum: Role) {
  return roleList.format(roles.slice(roles.indexOf(minimum)));
}

/**
 * Adds a sentence such as "Requires course Editor or Owner." to the description an agent sees. It
 * names every accepted role, so the agent does not need to know which roles are higher than others.
 * Pass the roles that the permission check uses, so that the sentence matches what is enforced.
 */
export function describeWithPermissions(
  description: string,
  { courseRole, courseInstanceRole }: ToolPermissions,
) {
  const requirements = [];
  if (courseRole) {
    requirements.push(`course ${listAcceptedRoles(COURSE_ROLES, courseRole)}`);
  }
  if (courseInstanceRole) {
    const accepted = listAcceptedRoles(COURSE_INSTANCE_ROLES, courseInstanceRole);
    requirements.push(`${accepted} in the target course instance`);
  }
  return `${description} Requires ${requirements.join(', and ')}.`;
}
