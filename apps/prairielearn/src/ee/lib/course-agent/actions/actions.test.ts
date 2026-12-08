import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import type { User } from '../../../../lib/db-types.js';
import { insertIssue } from '../../../../lib/issues.js';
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

const sql = loadSqlEquiv(import.meta.url);

let owner: User;
// A course owner with no access to student data.
let limited: User;
let student: User;
let studentEnrollmentId: string;
let issueId: string;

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
  const variantId = await queryScalar(sql.insert_preview_variant, { user_id: owner.id }, IdSchema);
  issueId = await insertIssue({
    variantId,
    studentMessage: 'Test issue',
    instructorMessage: 'instructor-reported issue',
    manuallyReported: true,
    courseCaused: true,
    courseData: {},
    systemData: {},
    userId: owner.id,
    authnUserId: owner.id,
  });
});

const issueAuditLogs = (id: string) =>
  queryRows(
    sql.select_issue_audit_logs,
    { issue_id: id },
    z.object({
      authn_user_id: IdSchema,
      old_state: z.object({ open: z.boolean() }),
      new_state: z.object({ open: z.boolean() }),
    }),
  );

function run(name: string, input: unknown, user = owner) {
  return runCourseAction(name, { user, course_id: '1', input });
}

it('refuses missing targets or missing roles without partial writes', async () => {
  await expect(run('issues_close', { issue_ids: [issueId] }, student)).rejects.toMatchObject({
    status: 403,
  });
  await expect(run('issues_close', { issue_ids: [issueId, '999999999'] })).rejects.toThrow(
    'no issue with ID 999999999',
  );
  expect(await issueAuditLogs(issueId)).toEqual([]);
});

it('labels students by UID or by enrollment ID, only with student data access in that course instance', async () => {
  const label = { course_instance_short_name: 'Sp15', label_name: 'Section A' };
  const byUid = { ...label, uids: [student.uid] };
  await expect(run('student_labels_add_students', byUid, limited)).rejects.toThrow(
    'Student Data Editor access in the course instance "Sp15"',
  );
  await expect(run('student_labels_add_students', byUid)).resolves.toEqual({
    summary: 'Added 1 student to the label "Section A".',
  });
  // Course data names students only by enrollment ID.
  const byEnrollment = { ...label, enrollment_ids: [studentEnrollmentId] };
  await expect(run('student_labels_remove_students', byEnrollment)).resolves.toEqual({
    summary: 'Removed 1 student from the label "Section A".',
  });
});

it('closes and reopens issues once, auditing only actual state changes', async () => {
  await expect(run('issues_close', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Closed 1 issue.',
  });
  await expect(run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 1 issue.',
  });
  await expect(run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 0 issues, and left 1 already open.',
  });
  expect(await issueAuditLogs(issueId)).toEqual([
    { authn_user_id: owner.id, old_state: { open: true }, new_state: { open: false } },
    { authn_user_id: owner.id, old_state: { open: false }, new_state: { open: true } },
  ]);
});
