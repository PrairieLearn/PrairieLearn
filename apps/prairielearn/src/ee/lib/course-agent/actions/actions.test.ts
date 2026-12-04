import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';

import {
  loadSqlEquiv,
  queryRows,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import type { User } from '../../../../lib/db-types.js';
import { insertReportedIssue } from '../../../../lib/issues.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../../../../models/course-permissions.js';
import { generateAndEnrollUsers } from '../../../../models/enrollment.js';
import { selectOptionalVariantById } from '../../../../models/variant.js';
import * as helperCourse from '../../../../tests/helperCourse.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { CourseActionError, action } from './action.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let owner: User;
// A course owner with no access to student data.
let limited: User;
let student: User;
let studentVariantId: string;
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
  const assessment_instance_id = await makeAssessmentInstance({
    assessment: await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw1-automaticTestSuite',
    }),
    user_id: student.id,
    authn_user_id: student.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  studentVariantId = await queryScalar(
    sql.insert_student_variant,
    {
      user_id: student.id,
      instance_question_id: await queryScalar(
        sql.select_instance_question_id,
        { assessment_instance_id },
        IdSchema,
      ),
    },
    IdSchema,
  );
});
afterAll(helperDb.after);

beforeEach(async () => {
  variantId = await queryScalar(sql.insert_preview_variant, { user_id: owner.id }, IdSchema);
});

/** Runs an action as the course action route does. */
function run(name: string, input: unknown, user = owner) {
  return runInTransactionAsync(() => COURSE_AGENT_ACTIONS[name].run(user, '1', input));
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
  // Whose variant it is, and so which role it needs, is only known once the run looks it up.
  await expect(
    run('issues_report', { variant_id: studentVariantId, description: 'x' }, limited),
  ).rejects.toThrow('Student Data Viewer');
  expect(await issues(studentVariantId)).toEqual([]);
});

it('undoes what a run wrote before it failed', async () => {
  COURSE_AGENT_ACTIONS.fails_after_writing = action({
    description: 'Reports an issue, then fails.',
    courseRole: 'Previewer',
    input: z.strictObject({}),
    run: async ({ ctx }) => {
      await insertReportedIssue({
        variant: (await selectOptionalVariantById(variantId))!,
        description: 'Written before the failure.',
        reportedBy: 'instructor',
        courseData: {},
        userId: ctx.user.id,
        authnUserId: ctx.user.id,
      });
      throw new CourseActionError('It failed after writing.');
    },
  });
  try {
    await expect(run('fails_after_writing', {})).rejects.toThrow('It failed after writing.');
  } finally {
    delete COURSE_AGENT_ACTIONS.fails_after_writing;
  }
  expect(await issues(variantId)).toEqual([]);
});

it('adds students to a label, and is refused without student data access in that course instance', async () => {
  const input = {
    course_instance_short_name: 'Sp15',
    label_name: 'Section A',
    uids: [student.uid],
  };
  await expect(run('student_labels_add_students', input)).resolves.toEqual({
    summary: 'Added 1 student to the label "Section A".',
  });
  await expect(run('student_labels_add_students', input, limited)).rejects.toThrow(
    'Student Data Editor access in the course instance "Sp15"',
  );
});
