import { afterAll, beforeAll, expect, it } from 'vitest';

import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import { selectAssessmentInstanceById } from '../../../../models/assessment-instance.js';
import { selectAssessmentByShortName } from '../../../../models/assessment.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { type CourseActionTestFixture, setupCourseActionTest } from './test-utils.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let fixture: CourseActionTestFixture;

beforeAll(async () => {
  fixture = await setupCourseActionTest();
});
afterAll(helperDb.after);

it("changes the time limit on a student's assessment instance, and refuses one on another assessment", async () => {
  const assessment = {
    course_instance_short_name: 'Sp15',
    assessment_short_name: 'hw1-automaticTestSuite',
  };
  const assessment_instance_id = await makeAssessmentInstance({
    assessment: await selectAssessmentByShortName({
      course_instance_id: '1',
      short_name: assessment.assessment_short_name,
    }),
    user_id: fixture.classmate.id,
    authn_user_id: fixture.classmate.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const instance = () => selectAssessmentInstanceById(assessment_instance_id);
  const input = { ...assessment, assessment_instance_ids: [assessment_instance_id] };
  const setRemaining = { ...input, change: 'set_remaining_minutes', minutes: 30 };

  expect(COURSE_AGENT_ACTIONS.set_assessment_instance_time_limit.describe(setRemaining)).toBe(
    'Give 1 assessment instance on hw1-automaticTestSuite in Sp15 30 minutes from now',
  );
  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...setRemaining,
      assessment_short_name: 'exam1-automaticTestSuite',
    }),
  ).rejects.toThrow(`has no assessment instance with ID ${assessment_instance_id}`);
  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...input,
      change: 'add_minutes',
      minutes: 10,
    }),
  ).rejects.toThrow('have a time limit to add to or subtract from');

  await expect(fixture.run('set_assessment_instance_time_limit', setRemaining)).resolves.toEqual({
    summary: 'Updated the time limit on 1 assessment instance.',
  });
  const { date_limit } = await instance();
  expect(date_limit?.getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);
  expect(date_limit?.getTime()).toBeLessThan(Date.now() + 31 * 60_000);

  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...input,
      change: 'set_closing_time',
      closing_time: '2400-06-01T15:30',
    }),
  ).resolves.toEqual({
    summary: 'Updated the time limit on 1 assessment instance.',
  });
  expect((await instance()).date_limit).toEqual(new Date('2400-06-01T20:30:00.000Z'));

  await execute(sql.close_assessment_instance, { assessment_instance_id });
  await expect(fixture.run('set_assessment_instance_time_limit', setRemaining)).rejects.toThrow(
    'because they are closed',
  );
  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...input,
      change: 'expire_now',
    }),
  ).rejects.toThrow('because they are already closed');
  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...input,
      change: 'expire_now',
      reopen_closed: true,
    }),
  ).rejects.toThrow('Cannot use reopen_closed with expire_now');
  await expect(
    fixture.run('set_assessment_instance_time_limit', {
      ...input,
      change: 'remove_limit',
      reopen_closed: true,
    }),
  ).resolves.toEqual({
    summary: 'Updated the time limit on 1 assessment instance (1 reopened).',
  });
  expect(await instance()).toMatchObject({ open: true, date_limit: null });
});
