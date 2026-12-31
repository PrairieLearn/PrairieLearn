import type { User } from '../../../../lib/db-types.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../../../../models/course-permissions.js';
import {
  generateAndEnrollUsers,
  selectEnrollmentsForUsersInCourse,
} from '../../../../models/enrollment.js';
import * as helperCourse from '../../../../tests/helperCourse.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { runCourseAction } from './index.js';

export interface CourseActionTestFixture {
  owner: User;
  /** A course owner with no access to student data. */
  limited: User;
  /** A course Viewer who can edit student data in Sp15. */
  assistant: User;
  student: User;
  classmate: User;
  studentEnrollmentId: string;
  classmateEnrollmentId: string;
  run: (name: string, input: unknown, user?: User) => ReturnType<typeof runCourseAction>;
}

export async function setupCourseActionTest(): Promise<CourseActionTestFixture> {
  await helperDb.before();
  await helperCourse.syncCourse();
  const insertOwner = (uid: string) =>
    insertCoursePermissionsByUserUid({
      course_id: '1',
      uid,
      course_role: 'Owner',
      authn_user_id: '1',
    });
  const owner = await insertOwner('owner@example.com');
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: owner.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  const limited = await insertOwner('limited@example.com');
  const assistant = await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid: 'assistant@example.com',
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: assistant.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  const [student, classmate] = await generateAndEnrollUsers({ count: 2, course_instance_id: '1' });
  const enrollments = await selectEnrollmentsForUsersInCourse({
    courseId: '1',
    userIds: [student.id, classmate.id],
  });
  const enrollmentIdOf = (user: User) =>
    enrollments.find(({ enrollment }) => enrollment.user_id === user.id)!.enrollment.id;

  return {
    owner,
    limited,
    assistant,
    student,
    classmate,
    studentEnrollmentId: enrollmentIdOf(student),
    classmateEnrollmentId: enrollmentIdOf(classmate),
    run: (name, input, user = owner) => runCourseAction(name, { user, course_id: '1', input }),
  };
}
