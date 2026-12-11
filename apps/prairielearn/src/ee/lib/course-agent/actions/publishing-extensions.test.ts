import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { dangerousFullSystemAuthz } from '../../../../lib/authz-data-lib.js';
import { selectCourseInstanceById } from '../../../../models/course-instances.js';
import { inviteStudentByUid } from '../../../../models/enrollment.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { type CourseActionTestFixture, setupCourseActionTest } from './test-utils.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let fixture: CourseActionTestFixture;

beforeAll(async () => {
  fixture = await setupCourseActionTest();
});
afterAll(helperDb.after);

it('adds, edits, and removes a publishing extension, only for course Editors after the course instance closes', async () => {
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
    uids: [fixture.student.uid, fixture.classmate.uid],
  };
  expect(COURSE_AGENT_ACTIONS.create_publishing_extension.describe(add)).toBe(
    'Add publishing extension "Makeup week" for 2 students in Sp15 until Jun 1, 2400, 12:00 PM',
  );
  // The Publishing page needs course Editor access as well as Student Data Editor.
  await expect(fixture.run('create_publishing_extension', add, fixture.assistant)).rejects.toThrow(
    'Editor access to the course',
  );
  await expect(
    fixture.run('create_publishing_extension', { ...add, end_date: '2400-05-01T12:00' }),
  ).rejects.toThrow('a publishing extension must end later than that');
  const invited = await inviteStudentByUid({
    uid: 'invited-secret@example.com',
    courseInstance: await selectCourseInstanceById('1'),
    requiredRole: ['System'],
    authzData: dangerousFullSystemAuthz(),
  });
  await expect(
    fixture.run('create_publishing_extension', {
      course_instance_short_name: 'Sp15',
      end_date: '2400-06-01T12:00',
      enrollment_ids: [invited.id],
    }),
  ).rejects.toSatisfy(
    (err: Error) =>
      err.message.includes(invited.id) && !err.message.includes('invited-secret@example.com'),
  );

  await expect(fixture.run('create_publishing_extension', add)).resolves.toEqual({
    summary: expect.stringMatching(
      /^Added the publishing extension "Makeup week" \(ID \d+\), giving 2 students access until .*2400/,
    ),
  });
  const [added] = await extensions();
  expect(added).toEqual({
    id: expect.any(String),
    name: 'Makeup week',
    end_date: new Date('2400-06-01T17:00:00.000Z'),
    enrollment_ids: [fixture.studentEnrollmentId, fixture.classmateEnrollmentId].sort(
      (a, b) => Number(a) - Number(b),
    ),
  });
  await expect(fixture.run('create_publishing_extension', add)).rejects.toMatchObject({
    status: 409,
  });

  const extension_id = added.id;
  expect(
    COURSE_AGENT_ACTIONS.update_publishing_extension.describe({
      course_instance_short_name: 'Sp15',
      extension_id: `0${extension_id}`,
      name: null,
      enrollment_ids: [`0${fixture.classmateEnrollmentId}`, fixture.classmateEnrollmentId],
    }),
  ).toBe(`Update publishing extension ${extension_id} in Sp15: clear name, cover only 1 student`);
  await expect(
    fixture.run('update_publishing_extension', {
      course_instance_short_name: 'Sp15',
      extension_id,
      end_date: '2400-05-01T12:00',
    }),
  ).rejects.toThrow('a publishing extension must end later than that');
  // Keeping its own name succeeds and leaves omitted fields untouched.
  await fixture.run('update_publishing_extension', {
    course_instance_short_name: 'Sp15',
    extension_id,
    name: 'Makeup week',
  });
  expect(await extensions()).toEqual([added]);
  await fixture.run('update_publishing_extension', {
    course_instance_short_name: 'Sp15',
    extension_id,
    name: null,
    enrollment_ids: [fixture.classmateEnrollmentId],
  });
  expect(await extensions()).toEqual([
    { ...added, name: null, enrollment_ids: [fixture.classmateEnrollmentId] },
  ]);

  await expect(
    fixture.run('delete_publishing_extension', {
      course_instance_short_name: 'Sp15',
      extension_id,
    }),
  ).resolves.toEqual({ summary: 'Removed the publishing extension, which covered 1 student.' });
  await expect(
    fixture.run('delete_publishing_extension', {
      course_instance_short_name: 'Sp15',
      extension_id,
    }),
  ).rejects.toMatchObject({ status: 404 });
  expect(await extensions()).toEqual([]);
});
