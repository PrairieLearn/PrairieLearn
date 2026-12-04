import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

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

import { CourseActionError } from './action.js';

import { COURSE_AGENT_ACTIONS, runCourseAction } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let owner: User;
// A course owner with no access to student data.
let limited: User;
let student: User;
let studentEnrollmentId: string;
let variantId: string;

const issues = (variant_id: string) =>
  queryRows(
    sql.select_issues,
    { variant_id },
    z.object({ student_message: z.string(), manually_reported: z.boolean(), user_id: IdSchema }),
  );

beforeAll(async () => {
  await helperDb.before();
  await helperCourse.syncCourse();
  const insertOwner = (uid: string) =>
    insertCoursePermissionsByUserUid({
      course_id: '1',
      uid,
      course_role: 'Owner',
      authn_user_id: '1',
    });
  owner = await insertOwner('owner@example.com');
  await insertCourseInstancePermissions({
    course_id: '1',
    course_instance_id: '1',
    user_id: owner.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: '1',
  });
  limited = await insertOwner('limited@example.com');
  [student] = await generateAndEnrollUsers({ count: 1, course_instance_id: '1' });
  [
    {
      enrollment: { id: studentEnrollmentId },
    },
  ] = await selectEnrollmentsForUsersInCourse({
    courseId: '1',
    userIds: [student.id],
  });
});
afterAll(helperDb.after);

beforeEach(async () => {
  variantId = await queryScalar(sql.insert_preview_variant, { user_id: owner.id }, IdSchema);
});

function run(name: string, input: unknown, user = owner) {
  return runCourseAction(name, { user, course_id: '1', input });
}

it('reports an issue as the instructor', async () => {
  await expect(
    run('issues_report', { variant_id: variantId, description: 'The figure does not load.' }),
  ).resolves.toEqual({ summary: expect.stringMatching(/^Reported issue #\d+ on addNumbers\.$/) });
  expect(await issues(variantId)).toEqual([
    { student_message: 'The figure does not load.', manually_reported: true, user_id: owner.id },
  ]);
});

it('refuses input that does not parse, or an instructor without the role, with a message for the agent', async () => {
  await expect(run('issues_report', { variant_id: variantId })).rejects.toThrow('description');
  await expect(
    run('issues_report', { variant_id: variantId, description: 'x' }, student),
  ).rejects.toThrow(CourseActionError);
  // The check looks up what the action acts on, too.
  await expect(
    COURSE_AGENT_ACTIONS.issues_close.check(owner, '1', { issue_ids: ['999999999'] }),
  ).rejects.toThrow('no issue with ID 999999999');
});

it('labels students by UID or by enrollment ID, only with student data access in that course instance', async () => {
  const label = { course_instance_short_name: 'Sp15', label_name: 'Section A' };
  const byUid = { ...label, uids: [student.uid] };
  await expect(
    COURSE_AGENT_ACTIONS.student_labels_add_students.check(limited, '1', byUid),
  ).rejects.toThrow('Student Data Editor access in the course instance "Sp15"');
  await expect(run('student_labels_add_students', byUid)).resolves.toEqual({
    summary: 'Added 1 student to the label "Section A".',
  });
  // Course data names students only by enrollment ID.
  const byEnrollment = { ...label, enrollment_ids: [studentEnrollmentId] };
  await expect(run('student_labels_remove_students', byEnrollment)).resolves.toEqual({
    summary: 'Removed 1 student from the label "Section A".',
  });
  await expect(
    run('student_labels_add_students', { ...byEnrollment, uids: [student.uid] }),
  ).rejects.toThrow('either enrollment_ids or uids');
});

it('reopens closed issues once, leaving open ones as they are', async () => {
  const report = await run('issues_report', { variant_id: variantId, description: 'Reopen me.' });
  const issueId = z.string().parse(/#(\d+)/.exec(report.summary)?.[1]);
  await expect(run('issues_close', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Closed 1 issue.',
  });
  await expect(run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 1 issue.',
  });
  await expect(run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 0 issues, and left 1 already open.',
  });
});
