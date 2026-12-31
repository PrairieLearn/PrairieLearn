import { z } from 'zod';

import {
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryRows,
  queryScalar,
} from '@prairielearn/postgres';
import { DateFromISOString } from '@prairielearn/zod';

import type { InstructorCourseInstanceRole, PageAuthzData } from '../lib/authz-data-lib.js';
import type { PageContext } from '../lib/client/page-context.js';
import {
  type Course,
  type CourseInstance,
  CourseInstanceSchema,
  UserSchema,
} from '../lib/db-types.js';
import { idsEqual } from '../lib/id.js';

type CourseContext = Course | PageContext<'course', 'student' | 'instructor'>['course'];

const sql = loadSqlEquiv(import.meta.url);

const CourseInstanceAuthzSchema = CourseInstanceSchema.extend({
  /** The earliest start date of an access rule. */
  start_date: DateFromISOString.nullable(),
  /** The latest end date of an access rule. */
  end_date: DateFromISOString.nullable(),
  has_course_instance_permission_view: z.boolean(),
  has_course_instance_permission_edit: z.boolean(),
});
export type CourseInstanceAuthz = z.infer<typeof CourseInstanceAuthzSchema>;

/**
 * Whether the user has `role` or higher in a course instance returned by
 * `selectCourseInstancesWithStaffAccess`.
 */
export function hasCourseInstanceRole(
  courseInstance: CourseInstanceAuthz,
  role: InstructorCourseInstanceRole,
) {
  return role === 'Student Data Editor'
    ? courseInstance.has_course_instance_permission_edit
    : courseInstance.has_course_instance_permission_view;
}

/** Groups course instance short names by the user's highest student data role in each. */
export function groupByStudentDataRole(courseInstances: CourseInstanceAuthz[]) {
  const shortNames = (instances: CourseInstanceAuthz[]) =>
    instances.map((ci) => ci.short_name).sort();
  return {
    student_data_editor: shortNames(
      courseInstances.filter((ci) => ci.has_course_instance_permission_edit),
    ),
    student_data_viewer: shortNames(
      courseInstances.filter(
        (ci) => ci.has_course_instance_permission_view && !ci.has_course_instance_permission_edit,
      ),
    ),
  };
}

export async function selectCourseInstanceById(id: string) {
  return await queryRow(
    sql.select_course_instance_by_id,
    { course_instance_id: id },
    CourseInstanceSchema,
  );
}

export async function selectOptionalCourseInstanceById(id: string) {
  return await queryOptionalRow(
    sql.select_course_instance_by_id,
    { course_instance_id: id },
    CourseInstanceSchema,
  );
}

export async function selectCourseInstanceByShortName({
  course,
  shortName,
}: {
  course: Course;
  shortName: string;
}): Promise<CourseInstance> {
  return queryRow(
    sql.select_course_instance_by_short_name,
    { course_id: course.id, short_name: shortName },
    CourseInstanceSchema,
  );
}

export async function selectOptionalCourseInstanceByShortName({
  course,
  shortName,
}: {
  course: Pick<Course, 'id'>;
  shortName: string;
}): Promise<CourseInstance | null> {
  return queryOptionalRow(
    sql.select_course_instance_by_short_name,
    { course_id: course.id, short_name: shortName },
    CourseInstanceSchema,
  );
}

export async function selectOptionalCourseInstanceIdByEnrollmentCode({
  enrollmentCode,
}: {
  enrollmentCode: string;
}): Promise<string | null> {
  const courseInstance = await queryOptionalRow(
    sql.select_course_instance_by_enrollment_code,
    { enrollment_code: enrollmentCode },
    CourseInstanceSchema,
  );

  return courseInstance?.id ?? null;
}

/**
 * Returns all course instances in the given courses to which the given user has staff access.
 *
 * Note that this does not take into account any effective user overrides that
 * may be in place. It is the caller's responsibility to further restrict
 * the results if necessary.
 */
export async function selectCourseInstancesWithStaffAccessInCourses({
  course_ids,
  user_id,
  is_administrator,
}: {
  course_ids: string[];
  user_id: string;
  is_administrator: boolean;
}) {
  return await queryRows(
    sql.select_course_instances_with_staff_access,
    { course_ids, user_id, is_administrator },
    CourseInstanceAuthzSchema,
  );
}

/**
 * Returns all course instances to which the given user has staff access.
 *
 * If the user is emulating another user, the results will be filtered to only
 * include course instances to which both the authenticated user and the
 * emulated user have access.
 */
export async function selectCourseInstancesWithStaffAccess({
  course,
  authzData,
}: {
  course: CourseContext;
  authzData: PageAuthzData;
}) {
  const authnCourseInstances = await selectCourseInstancesWithStaffAccessInCourses({
    course_ids: [course.id],
    user_id: authzData.authn_user.id,
    is_administrator: authzData.authn_is_administrator,
  });

  if (idsEqual(authzData.user.id, authzData.authn_user.id)) {
    return authnCourseInstances;
  }

  const authzCourseInstances = await selectCourseInstancesWithStaffAccessInCourses({
    course_ids: [course.id],
    user_id: authzData.user.id,
    is_administrator: authzData.is_administrator,
  });

  // Retain only the course instances for which the authn user also has access.
  const authnCourseIds = new Set(authnCourseInstances.map((c) => c.id));
  return authzCourseInstances.filter((authzCourseInstance) => {
    return authnCourseIds.has(authzCourseInstance.id);
  });
}

/**
 * Returns all users with at least the given minimal role for the given course instance.
 *
 * @param params
 * @param params.courseInstance - The course instance to check access for.
 * @param params.minimalRole - The minimal role to check access for.
 *
 * @returns All users with at least the given minimal role for the given course instance.
 */
export async function selectUsersWithCourseInstanceAccess({
  courseInstance,
  minimalRole,
}: {
  courseInstance: CourseInstance;
  minimalRole: 'Student Data Viewer' | 'Student Data Editor';
}) {
  return await queryRows(
    sql.select_users_with_course_instance_access,
    { course_instance_id: courseInstance.id, minimal_role: minimalRole },
    UserSchema,
  );
}

export async function selectCourseInstanceGraderStaff({
  courseInstance,
}: {
  courseInstance: CourseInstance;
}) {
  return await selectUsersWithCourseInstanceAccess({
    courseInstance,
    minimalRole: 'Student Data Editor',
  });
}

/**
 * Returns if the course has any non-deleted course instances.
 */
export async function selectCourseHasCourseInstances({
  course,
}: {
  course: CourseContext;
}): Promise<boolean> {
  return await queryScalar(
    sql.select_course_has_course_instances,
    { course_id: course.id },
    z.boolean(),
  );
}

export async function selectCourseInstanceByUuid({
  course,
  uuid,
}: {
  course: CourseContext;
  uuid: string;
}): Promise<CourseInstance> {
  return await queryRow(
    sql.select_course_instance_by_uuid,
    { uuid, course_id: course.id },
    CourseInstanceSchema,
  );
}
