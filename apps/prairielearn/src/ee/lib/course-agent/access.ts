import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import type { ScoutWorkspace } from '@prairielearn/course-agent-types';
import { loadSqlEquiv, queryRow } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  CoursePageAuthzDataSchema,
  type PageAuthzData,
  makePageAuthzData,
} from '../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../lib/authz-data.js';
import { config } from '../../../lib/config.js';
import type { Course, CourseAgentConversation, Institution, User } from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectCourseInstancesWithStaffAccess } from '../../../models/course-instances.js';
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

/** Checkpoints include data, scripts, native history and tool definitions. Never reuse one
 * across permission sets, even when the user still has access to Scout. */
export async function scoutAccess(
  course: Course,
  authzData: PageAuthzData,
  administrator = authzData.authn_is_administrator,
) {
  // System administrator mode grants course ownership only. Data still needs a separate grant.
  const instances = (
    await selectCourseInstancesWithStaffAccess({
      course,
      authzData: CoursePageAuthzDataSchema.parse({
        ...authzData,
        authn_is_administrator: false,
        is_administrator: false,
      }),
    })
  )
    .filter((ci) => ci.has_course_instance_permission_view)
    .map((ci) => ({ id: ci.id, name: ci.short_name, edit: ci.has_course_instance_permission_edit }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const workspace: ScoutWorkspace = {
    source: authzData.has_course_permission_edit
      ? 'edit'
      : authzData.has_course_permission_view
        ? 'read'
        : 'none',
    preview: authzData.has_course_permission_preview,
    studentData: instances.some((ci) => ci.edit) ? 'edit' : instances.length ? 'read' : 'none',
  };
  const scope = {
    administrator,
    role: authzData.course_role,
    instances: Object.fromEntries(instances.map((ci) => [ci.id, ci.edit])),
  };
  return { workspace, scope, instances };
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
  const access = await scoutAccess(context.course, context.authz_data, administrator);
  return isDeepStrictEqual(access.scope, conversation.access_scope)
    ? { ...context, ...access, administrator, user }
    : null;
}
