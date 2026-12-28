import { AsyncLocalStorage } from 'node:async_hooks';

import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  executeRow,
  loadSqlEquiv,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import type { CourseInstance, User } from '../../lib/db-types.js';
import { selectCourseInstanceById } from '../../models/course-instances.js';
import * as helperCourse from '../../tests/helperCourse.js';
import * as helperDb from '../../tests/helperDb.js';
import { createLti13CourseInstance, createUser } from '../../tests/utils/enrollment-identity.js';
import {
  type RosterSyncSnapshot,
  RosterSyncSnapshotSchema,
} from '../lib/lti13-roster-sync-snapshot.js';

import {
  insertManualLti13RosterSyncOperation,
  selectOptionalLti13RosterSyncOperation,
} from './lti13-roster-sync-operation.js';

const sql = loadSqlEquiv(import.meta.url);

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

function makeMember(member: Partial<RosterMember> = {}): RosterMember {
  return { sub: 'sub-1', uin: 'uin-1', name: 'Student One', email: 'one@example.com', ...member };
}

function makeSnapshot(members: RosterMember[] = [makeMember()]): RosterSyncSnapshot {
  return {
    roster: { schema_version: 1, members },
    roster_data: {
      schema_version: 1,
      pages: [
        {
          id: 'https://lms.example.com/memberships',
          context: { id: 'context' },
          members: [
            { user_id: 'sub-1', status: 'ACTIVE', vendor_extension: { nested: [1, null] } },
          ],
        },
      ],
    },
  };
}

describe('LTI 1.3 roster sync operations', () => {
  let courseInstance: CourseInstance;
  let otherCourseInstance: CourseInstance;
  let link: { id: string };
  let instructor: User;

  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse();
    courseInstance = await selectCourseInstanceById('1');
    otherCourseInstance = await selectCourseInstanceById('2');
    link = await createLti13CourseInstance(courseInstance);
    instructor = await createUser({ prefix: 'roster-instructor' });
  });

  afterAll(helperDb.after);

  async function insertOperation(snapshot: RosterSyncSnapshot) {
    const operation = await insertManualLti13RosterSyncOperation({
      course_instance_id: courseInstance.id,
      lti13_course_instance_id: link.id,
      created_by: instructor.id,
      snapshot,
    });
    assert.isNotNull(operation);
    return operation;
  }

  it('stores a pending operation and reads its snapshot back unchanged', async () => {
    const snapshot = makeSnapshot([
      makeMember(),
      makeMember({ sub: 'sub-2', uin: 'uin-2', name: null, email: null }),
    ]);
    const { id } = await insertOperation(snapshot);

    const operation = await selectOptionalLti13RosterSyncOperation({
      id,
      course_instance_id: courseInstance.id,
    });
    assert.isNotNull(operation);
    assert.equal(operation.status, 'pending');
    assert.equal(operation.created_by, instructor.id);
    assert.equal(operation.lti13_course_instance_id, link.id);
    assert.isNull(operation.review_decisions);
    assert.deepEqual(RosterSyncSnapshotSchema.parse(operation), snapshot);
  });

  it('does not cross course instances', async () => {
    const { id } = await insertOperation(makeSnapshot());
    assert.isNull(
      await selectOptionalLti13RosterSyncOperation({
        id,
        course_instance_id: otherCourseInstance.id,
      }),
    );

    assert.isNull(
      await insertManualLti13RosterSyncOperation({
        course_instance_id: otherCourseInstance.id,
        lti13_course_instance_id: link.id,
        created_by: instructor.id,
        snapshot: makeSnapshot(),
      }),
    );
  });

  it('returns null when the link is being removed at the same time', async () => {
    const removedLink = await createLti13CourseInstance(courseInstance);
    const runOutsideTransaction = AsyncLocalStorage.snapshot();

    const { pendingInsert } = await runInTransactionAsync(async () => {
      await executeRow(sql.delete_lti13_course_instance, { id: removedLink.id });
      const pendingInsert = runOutsideTransaction(() =>
        insertManualLti13RosterSyncOperation({
          course_instance_id: courseInstance.id,
          lti13_course_instance_id: removedLink.id,
          created_by: instructor.id,
          snapshot: makeSnapshot(),
        }),
      );
      await vi.waitFor(
        async () => assert.isTrue(await queryScalar(sql.is_blocking_another_query, z.boolean())),
        { timeout: 5000 },
      );
      return { pendingInsert };
    });

    assert.isNull(await pendingInsert);
  });

  it.each([
    ['duplicate subs', [makeMember(), makeMember({ uin: 'uin-2' })], /duplicate subs/],
    ['duplicate UINs', [makeMember(), makeMember({ sub: 'sub-2' })], /duplicate UINs/],
    ['an unexpanded UIN', [makeMember({ uin: '$Canvas.user.sisIntegrationId' })], /not usable/],
  ])('refuses to store a roster with %s', async (_name, members, error) => {
    await expect(insertOperation(makeSnapshot(members))).rejects.toThrow(error);
  });

  it.each([
    ['has an unsupported version', { schema_version: 999, members: [] }],
    ['has unknown fields', { schema_version: 1, members: [], extra: true }],
  ])('returns the operation but fails to parse it when its roster %s', async (_name, roster) => {
    const { id } = await insertOperation(makeSnapshot());
    await executeRow(sql.update_roster, { id, roster: JSON.stringify(roster) });

    const operation = await selectOptionalLti13RosterSyncOperation({
      id,
      course_instance_id: courseInstance.id,
    });
    assert.isNotNull(operation);
    assert.isFalse(RosterSyncSnapshotSchema.safeParse(operation).success);
  });
});
