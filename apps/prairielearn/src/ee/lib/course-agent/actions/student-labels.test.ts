import { afterAll, beforeAll, expect, it } from 'vitest';

import * as helperDb from '../../../../tests/helperDb.js';

import { type CourseActionTestFixture, setupCourseActionTest } from './test-helpers.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

let fixture: CourseActionTestFixture;

beforeAll(async () => {
  fixture = await setupCourseActionTest();
});
afterAll(helperDb.after);

it('labels students by UID or by enrollment ID, only with student data access in that course instance', async () => {
  const label = { course_instance_short_name: 'Sp15', label_name: 'Section A' };
  const byUid = { ...label, uids: [fixture.student.uid] };
  expect(COURSE_AGENT_ACTIONS.student_labels_add_students.describe(byUid)).toBe(
    'Add 1 student to the label "Section A" in Sp15',
  );
  await expect(fixture.run('student_labels_add_students', byUid, fixture.limited)).rejects.toThrow(
    'Student Data Editor access in the course instance "Sp15"',
  );
  await expect(fixture.run('student_labels_add_students', byUid)).resolves.toEqual({
    summary: 'Added 1 student to the label "Section A".',
  });
  // Course data names students only by enrollment ID.
  const byEnrollment = { ...label, enrollment_ids: [fixture.studentEnrollmentId] };
  await expect(fixture.run('student_labels_remove_students', byEnrollment)).resolves.toEqual({
    summary: 'Removed 1 student from the label "Section A".',
  });
});
