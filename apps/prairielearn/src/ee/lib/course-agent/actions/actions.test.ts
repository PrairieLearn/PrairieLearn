import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../../../../lib/authz-data-lib.js';
import type { User } from '../../../../lib/db-types.js';
import { insertIssue } from '../../../../lib/issues.js';
import { selectAssessmentInstanceById } from '../../../../models/assessment-instance.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import { selectCourseInstanceById } from '../../../../models/course-instances.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../../../../models/course-permissions.js';
import {
  generateAndEnrollUsers,
  inviteStudentByUid,
  selectEnrollmentsForUsersInCourse,
} from '../../../../models/enrollment.js';
import * as helperCourse from '../../../../tests/helperCourse.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { COURSE_AGENT_ACTIONS, runCourseAction } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let owner: User;
// A course owner with no access to student data.
let limited: User;
// A course Viewer who can edit student data in Sp15.
let assistant: User;
let student: User;
let classmate: User;
let studentEnrollmentId: string;
let classmateEnrollmentId: string;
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
  assistant = await insertCoursePermissionsByUserUid({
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
  [student, classmate] = await generateAndEnrollUsers({ count: 2, course_instance_id: '1' });
  const enrollments = await selectEnrollmentsForUsersInCourse({
    courseId: '1',
    userIds: [student.id, classmate.id],
  });
  const enrollmentIdOf = (user: User) =>
    enrollments.find(({ enrollment }) => enrollment.user_id === user.id)!.enrollment.id;
  studentEnrollmentId = enrollmentIdOf(student);
  classmateEnrollmentId = enrollmentIdOf(classmate);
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
  expect(COURSE_AGENT_ACTIONS.student_labels_add_students.describe(byUid)).toBe(
    'Add 1 student to the label "Section A" in Sp15',
  );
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
  expect(COURSE_AGENT_ACTIONS.issues_close.describe({ issue_ids: [issueId, '7', issueId] })).toBe(
    `Close issues #${issueId} and #7`,
  );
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

it('adds, edits, and removes an extension, only for course Editors after the course instance closes', async () => {
  const extensions = () =>
    queryRows(
      sql.select_extensions,
      { course_instance_id: '1' },
      z.object({
        id: IdSchema,
        name: z.string().nullable(),
        end_date: z.date(),
        enrollment_ids: z.array(IdSchema).nullable(),
      }),
    );
  const add = {
    course_instance_short_name: 'Sp15',
    name: 'Makeup week',
    end_date: '2400-06-01T12:00',
    uids: [student.uid, classmate.uid],
  };
  expect(COURSE_AGENT_ACTIONS.extensions_add.describe(add)).toBe(
    'Extend 2 students\' access to Sp15 until Jun 1, 2400, 12:00 PM, as "Makeup week"',
  );
  // The Publishing page needs course Editor access as well as Student Data Editor.
  await expect(run('extensions_add', add, assistant)).rejects.toThrow(
    'Editor access to the course',
  );
  await expect(run('extensions_add', { ...add, end_date: '2400-05-01T12:00' })).rejects.toThrow(
    'an extension must end later than that',
  );
  const invited = await inviteStudentByUid({
    uid: 'invited-secret@example.com',
    courseInstance: await selectCourseInstanceById('1'),
    requiredRole: ['System'],
    authzData: dangerousFullSystemAuthz(),
  });
  await expect(
    run('extensions_add', {
      course_instance_short_name: 'Sp15',
      end_date: '2400-06-01T12:00',
      enrollment_ids: [invited.id],
    }),
  ).rejects.toSatisfy(
    (err: Error) =>
      err.message.includes(invited.id) && !err.message.includes('invited-secret@example.com'),
  );

  await expect(run('extensions_add', add)).resolves.toEqual({
    summary: expect.stringMatching(
      /^Added the extension "Makeup week" \(ID \d+\), giving 2 students access until .*2400/,
    ),
  });
  const [added] = await extensions();
  expect(added).toEqual({
    id: expect.any(String),
    name: 'Makeup week',
    end_date: new Date('2400-06-01T17:00:00.000Z'),
    enrollment_ids: [studentEnrollmentId, classmateEnrollmentId].sort(
      (a, b) => Number(a) - Number(b),
    ),
  });

  const extension_id = added.id;
  expect(
    COURSE_AGENT_ACTIONS.extensions_edit.describe({
      course_instance_short_name: 'Sp15',
      extension_id: `0${extension_id}`,
      name: null,
      enrollment_ids: [`0${classmateEnrollmentId}`, classmateEnrollmentId],
    }),
  ).toBe(`Change extension ${extension_id} in Sp15 to have no name and cover only 1 student`);
  await expect(
    run('extensions_edit', {
      course_instance_short_name: 'Sp15',
      extension_id,
      end_date: '2400-05-01T12:00',
    }),
  ).rejects.toThrow('an extension must end later than that');
  // Keeping its own name succeeds and leaves omitted fields untouched.
  await run('extensions_edit', {
    course_instance_short_name: 'Sp15',
    extension_id,
    name: 'Makeup week',
  });
  expect(await extensions()).toEqual([added]);
  await run('extensions_edit', {
    course_instance_short_name: 'Sp15',
    extension_id,
    name: null,
    enrollment_ids: [classmateEnrollmentId],
  });
  expect(await extensions()).toEqual([
    { ...added, name: null, enrollment_ids: [classmateEnrollmentId] },
  ]);

  await expect(
    run('extensions_remove', { course_instance_short_name: 'Sp15', extension_id }),
  ).resolves.toEqual({ summary: 'Removed the extension, which covered 1 student.' });
  expect(await extensions()).toEqual([]);
});

it("changes the time limit on a student's attempt, and refuses one on another assessment", async () => {
  const assessment = {
    course_instance_short_name: 'Sp15',
    assessment_tid: 'hw1-automaticTestSuite',
  };
  const assessment_instance_id = await makeAssessmentInstance({
    assessment: await selectAssessmentByTid({
      course_instance_id: '1',
      tid: assessment.assessment_tid,
    }),
    user_id: classmate.id,
    authn_user_id: classmate.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const attempt = () => selectAssessmentInstanceById(assessment_instance_id);
  const input = { ...assessment, assessment_instance_ids: [assessment_instance_id] };
  const setRemaining = { ...input, change: 'set_remaining_minutes', minutes: 30 };

  expect(COURSE_AGENT_ACTIONS.assessment_instances_set_time_limit.describe(setRemaining)).toBe(
    'Give 1 attempt on hw1-automaticTestSuite in Sp15 30 minutes from now',
  );
  await expect(
    run('assessment_instances_set_time_limit', {
      ...setRemaining,
      assessment_tid: 'exam1-automaticTestSuite',
    }),
  ).rejects.toThrow(`has no attempt with ID ${assessment_instance_id}`);
  await expect(
    run('assessment_instances_set_time_limit', {
      ...input,
      change: 'add_minutes',
      minutes: 10,
    }),
  ).rejects.toThrow('no time limit to add to or subtract from');

  await expect(run('assessment_instances_set_time_limit', setRemaining)).resolves.toEqual({
    summary: 'Changed the time limit on 1 attempt.',
  });
  const { date_limit } = await attempt();
  expect(date_limit?.getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);
  expect(date_limit?.getTime()).toBeLessThan(Date.now() + 31 * 60_000);

  await expect(
    run('assessment_instances_set_time_limit', {
      ...input,
      change: 'set_closing_time',
      closing_time: '2400-06-01T15:30',
    }),
  ).resolves.toEqual({
    summary: 'Changed the time limit on 1 attempt.',
  });
  expect((await attempt()).date_limit).toEqual(new Date('2400-06-01T20:30:00.000Z'));

  await execute(sql.close_attempt, { assessment_instance_id });
  await expect(run('assessment_instances_set_time_limit', setRemaining)).rejects.toThrow(
    'closed, so the change does nothing',
  );
  await expect(
    run('assessment_instances_set_time_limit', {
      ...input,
      change: 'expire_now',
    }),
  ).rejects.toThrow('already closed, so expire_now does nothing');
  await expect(
    run('assessment_instances_set_time_limit', {
      ...input,
      change: 'expire_now',
      reopen_closed: true,
    }),
  ).rejects.toThrow('Cannot use reopen_closed with expire_now');
  await expect(
    run('assessment_instances_set_time_limit', {
      ...input,
      change: 'remove_limit',
      reopen_closed: true,
    }),
  ).resolves.toEqual({
    summary: 'Changed the time limit on 1 attempt, reopening 1 that had closed.',
  });
  expect(await attempt()).toMatchObject({ open: true, date_limit: null });
});
