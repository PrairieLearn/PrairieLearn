import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import type { ScoutWorkspace } from '@prairielearn/course-agent-types';
import { loadSqlEquiv, queryRow } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { type PageAuthzData, makePageAuthzData } from '../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, CourseAgentConversation, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectUserById } from '../../../models/user.js';

const sql = loadSqlEquiv(import.meta.url);

interface Context {
  course: Course;
  institution: Institution;
  authz_data: Pick<
    PageAuthzData,
    'course_role' | 'authn_course_role' | 'has_course_permission_preview'
  > & {
    user: { id: string };
    authn_user: { id: string };
    course_instance_role?: string;
    authn_course_instance_role?: string;
    has_course_instance_permission_view?: boolean;
  };
}

/** An emulated identity cannot safely share the signed-in user's persistent workspace. */
export async function courseAgentEnabled({ course, institution, authz_data: authz }: Context) {
  if (
    !isEnterprise() ||
    !config.courseAgentServiceUrl ||
    !config.courseAgentServiceToken ||
    course.example_course
  ) {
    return false;
  }
  if (authz.user.id !== authz.authn_user.id || authz.course_role !== authz.authn_course_role) {
    return false;
  }
  if (authz.course_instance_role !== authz.authn_course_instance_role) return false;
  if (!authz.has_course_permission_preview && !authz.has_course_instance_permission_view) {
    return false;
  }
  return features.enabled('course-agent', {
    institution_id: institution.id,
    course_id: course.id,
    user_id: authz.authn_user.id,
  });
}

// Only access to the physical checkout is fixed. Student grants can change every turn.
export function scoutScope(authz: PageAuthzData, administrator = authz.authn_is_administrator) {
  const source: ScoutWorkspace['source'] = authz.has_course_permission_edit
    ? 'edit'
    : authz.has_course_permission_view
      ? 'read'
      : 'none';
  return { source, administrator };
}

/** Instance-only staff need an actual staff instance to construct their authorization context.
 * System administration is opted into at creation and rechecked for every background operation. */
export async function buildCourseAgentOwnerAuthz({
  user,
  course_id,
  course_instance_id = null,
  administrator = false,
}: {
  user: User;
  course_id: string;
  course_instance_id?: string | null;
  administrator?: boolean;
}) {
  const staff = await queryRow(
    sql.select_staff_context,
    { course_id, user_id: user.id },
    z.object({ administrator: z.boolean(), instance_id: IdSchema.nullable() }),
  );
  if (administrator && !staff.administrator) return null;
  const { authzData, course, institution } = await constructCourseOrInstanceContext({
    user,
    course_id,
    course_instance_id: course_instance_id ?? staff.instance_id,
    ip: null,
    req_date: new Date(),
    is_administrator: false,
    overrides: { mode: 'Public', course_role: administrator ? 'Owner' : null },
  });
  if (
    !authzData ||
    (!authzData.has_course_permission_preview && !authzData.has_course_instance_permission_view)
  ) {
    return null;
  }
  const authz_data = makePageAuthzData({ authzData, is_administrator: false });
  return { course, institution, authz_data };
}

export async function currentScoutAccess(conversation: CourseAgentConversation) {
  if (!conversation.access_scope) return null;
  const user = await selectUserById(conversation.user_id);
  const administrator = conversation.access_scope.administrator;
  const context = await buildCourseAgentOwnerAuthz({
    user,
    course_id: conversation.course_id,
    administrator,
  });
  if (!context || !(await courseAgentEnabled(context))) return null;
  const scope = scoutScope(context.authz_data, administrator);
  return isDeepStrictEqual(scope, conversation.access_scope)
    ? { ...context, scope, administrator, user }
    : null;
}
