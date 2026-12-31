import { afterAll, assert, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import * as groupUpdate from '../lib/group-update.js';
import { createGroup, deleteAllGroups, deleteGroup } from '../lib/groups.js';
import {
  insertGroupAssessmentInstance,
  selectAssessmentInstanceById,
} from '../models/assessment-instance.js';
import { selectAssessmentById } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';

import * as helperServer from './helperServer.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);
const locals: Record<string, any> = {};

const GroupCountsSchema = z.object({
  groups: z.number(),
  groups_with_members: z.number(),
  users: z.number(),
  memberships: z.number(),
});

describe(
  'test random groups and delete groups',
  { timeout: 20_000, concurrent: false },
  function () {
    beforeAll(helperServer.before());

    afterAll(helperServer.after);

    test('get group-based homework assessment', async () => {
      const assessmentIds = await sqldb.queryScalars(sql.select_group_work_assessment, IdSchema);
      assert.equal(assessmentIds.length, 2);
      locals.assessment_id = assessmentIds[0];
    });

    test('create 500 users', async () => {
      const result = await generateAndEnrollUsers({ count: 500, course_instance_id: '1' });
      assert.equal(result.length, 500);
    });

    test('randomly assign groups', async () => {
      const assessment = await selectAssessmentById(locals.assessment_id);
      const course_instance = await selectCourseInstanceById(assessment.course_instance_id);
      const job_sequence_id = await groupUpdate.randomGroups({
        course_instance,
        assessment,
        user_id: '1',
        authn_user_id: '1',
        max_group_size: 10,
        min_group_size: 10,
        authzData: dangerousFullSystemAuthz(),
      });
      await helperServer.waitForJobSequenceSuccess(job_sequence_id);
    });

    test('check groups and users', async () => {
      const counts = await sqldb.queryRow(
        sql.group_counts,
        { assessment_id: locals.assessment_id },
        GroupCountsSchema,
      );
      assert.deepEqual(counts, {
        groups: 50,
        groups_with_members: 50,
        users: 500,
        memberships: 500,
      });
    });

    test('delete groups', async () => {
      await deleteAllGroups(locals.assessment_id, '1');

      const counts = await sqldb.queryRow(
        sql.group_counts,
        { assessment_id: locals.assessment_id },
        GroupCountsSchema,
      );
      assert.deepEqual(counts, { groups: 0, groups_with_members: 0, users: 0, memberships: 0 });
    });
  },
);

describe(
  'deleting a group closes its assessment instances',
  { timeout: 20_000, concurrent: false },
  function () {
    beforeAll(helperServer.before());
    afterAll(helperServer.after);

    let assessmentId: string;
    let courseInstance: Awaited<ReturnType<typeof selectCourseInstanceById>>;
    let assessment: Awaited<ReturnType<typeof selectAssessmentById>>;
    let userUids: string[];

    test('setup', async () => {
      const assessmentIds = await sqldb.queryScalars(sql.select_group_work_assessment, IdSchema);
      assessmentId = assessmentIds[0];
      assessment = await selectAssessmentById(assessmentId);
      courseInstance = await selectCourseInstanceById(assessment.course_instance_id);
      const users = await generateAndEnrollUsers({ count: 3, course_instance_id: '1' });
      userUids = users.map((u) => u.uid);
    });

    test('deleting a single group closes its assessment instance', async () => {
      const group = await createGroup({
        course_instance: courseInstance,
        assessment,
        group_name: 'testgroup1',
        uids: [userUids[0]],
        authn_user_id: '1',
        authzData: dangerousFullSystemAuthz(),
      });

      // Create an open assessment instance for the group.
      const ai = await insertGroupAssessmentInstance({
        assessment_id: assessmentId,
        group_id: group.id,
        authn_user_id: '1',
      });
      assert.isTrue(ai.open);

      await deleteGroup(assessmentId, group.id, '1');

      const updated = await selectAssessmentInstanceById(ai.id);
      assert.isFalse(updated.open);
      assert.isNotNull(updated.closed_at);
    });

    test('deleting all groups closes their assessment instances', async () => {
      const group = await createGroup({
        course_instance: courseInstance,
        assessment,
        group_name: 'testgroup2',
        uids: [userUids[1]],
        authn_user_id: '1',
        authzData: dangerousFullSystemAuthz(),
      });

      const ai = await insertGroupAssessmentInstance({
        assessment_id: assessmentId,
        group_id: group.id,
        authn_user_id: '1',
      });
      assert.isTrue(ai.open);

      await deleteAllGroups(assessmentId, '1');

      const updated = await selectAssessmentInstanceById(ai.id);
      assert.isFalse(updated.open);
      assert.isNotNull(updated.closed_at);
    });
  },
);

describe('only joined students can be added to a group', { concurrent: false }, function () {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('rejects a student whose re-invitation is still bound to them', async () => {
    const [assessmentId] = await sqldb.queryScalars(sql.select_group_work_assessment, IdSchema);
    const assessment = await selectAssessmentById(assessmentId);
    const courseInstance = await selectCourseInstanceById(assessment.course_instance_id);
    const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: '1' });
    await sqldb.execute(sql.set_enrollment_status_by_uid, { uid: user.uid, status: 'rejected' });

    await expect(
      createGroup({
        course_instance: courseInstance,
        assessment,
        group_name: 'rejectedgroup',
        uids: [user.uid],
        authn_user_id: '1',
        authzData: dangerousFullSystemAuthz(),
      }),
    ).rejects.toThrow(`User ${user.uid} is not enrolled in this course.`);
  });
});
