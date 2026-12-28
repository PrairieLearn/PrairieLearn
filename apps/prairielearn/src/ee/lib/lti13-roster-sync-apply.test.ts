import { afterAll, assert, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  execute,
  loadSqlEquiv,
  queryRow,
  queryRows,
  queryScalar,
  queryScalars,
} from '@prairielearn/postgres';
import { DateFromISOString, IdSchema } from '@prairielearn/zod';

import type { AuthzDataWithEffectiveUser } from '../../lib/authz-data-lib.js';
import {
  AuditEventSchema,
  type CourseInstance,
  type Enrollment,
  EnrollmentSchema,
  type EnumEnrollmentStatus,
  type Lti13CourseInstance,
  Lti13CourseInstanceSchema,
  type Lti13Instance,
  Lti13InstanceSchema,
  Lti13RosterSyncOperationSchema,
  type User,
} from '../../lib/db-types.js';
import { selectCourseInstanceById } from '../../models/course-instances.js';
import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';
import { setEnrollmentStatus } from '../../models/enrollment.js';
import * as helperCourse from '../../tests/helperCourse.js';
import * as helperDb from '../../tests/helperDb.js';
import { createEnrollment, createUser } from '../../tests/utils/enrollment-identity.js';
import { insertManualLti13RosterSyncOperation } from '../models/lti13-roster-sync-operation.js';

import { applyReviewedRosterSync } from './lti13-roster-sync-apply.js';
import type { RosterSyncReviewedChange, RosterSyncSnapshot } from './lti13-roster-sync-snapshot.js';

const sql = loadSqlEquiv(import.meta.url);

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

function makeMember(sub: string, member: Partial<RosterMember> = {}): RosterMember {
  return { sub, uin: `uin-${sub}`, name: `LMS ${sub}`, email: `${sub}@example.com`, ...member };
}

function reviewed(
  action: RosterSyncReviewedChange['action'],
  sub: string | null,
  enrollment: Enrollment | null,
  approved = true,
): RosterSyncReviewedChange {
  return {
    action,
    sub,
    enrollment: enrollment && { id: enrollment.id, status: enrollment.status },
    approved,
  };
}

describe('applyReviewedRosterSync', () => {
  let courseInstance: CourseInstance;
  let instructor: User;
  let authzData: AuthzDataWithEffectiveUser;
  let lti13Instance: Lti13Instance;
  let link: Lti13CourseInstance;

  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse();
    courseInstance = await selectCourseInstanceById('1');
    instructor = await createUser({ prefix: 'roster-instructor' });
    authzData = {
      user: instructor,
      authn_user: instructor,
      has_course_instance_permission_view: true,
      has_course_instance_permission_edit: true,
    } as unknown as AuthzDataWithEffectiveUser;
    lti13Instance = await queryRow(
      sql.insert_lti13_instance,
      { institution_id: '1' },
      Lti13InstanceSchema,
    );
    link = await queryRow(
      sql.insert_lti13_course_instance,
      { course_instance_id: courseInstance.id, lti13_instance_id: lti13Instance.id },
      Lti13CourseInstanceSchema,
    );
  });

  afterAll(helperDb.after);

  beforeEach(async () => {
    await execute(sql.reset, { course_instance_id: courseInstance.id });
  });

  async function enroll(status: EnumEnrollmentStatus) {
    const user = await createUser({ prefix: status });
    const enrollment = await createEnrollment({
      courseInstance,
      userId: user.id,
      status,
      firstJoinedAt: new Date('2026-01-01T00:00:00Z'),
    });
    return { user, enrollment };
  }

  async function createOperation(members: RosterMember[]) {
    const operation = await insertManualLti13RosterSyncOperation({
      course_instance_id: courseInstance.id,
      lti13_course_instance_id: link.id,
      created_by: instructor.id,
      snapshot: {
        roster: { schema_version: 1, members },
        roster_data: { schema_version: 1, pages: [] },
      },
    });
    assert.isNotNull(operation);
    return operation;
  }

  async function apply(operation_id: string, reviewedChanges: RosterSyncReviewedChange[]) {
    return await applyReviewedRosterSync({
      operation_id,
      course_instance_id: courseInstance.id,
      reviewedChanges,
      authzData,
      requiredRole: ['Student Data Editor'],
    });
  }

  async function selectEnrollments() {
    const rows = await queryRows(
      sql.select_enrollments,
      { course_instance_id: courseInstance.id },
      EnrollmentSchema,
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  async function selectOperation(id: string) {
    return await queryRow(sql.select_operation, { id }, Lti13RosterSyncOperationSchema);
  }

  it('makes each kind of approved change and records the review', async () => {
    const left = await enroll('left');
    const joined = await enroll('joined');
    const reinvited = await enroll('invited');
    const rejected = await createEnrollment({
      courseInstance,
      status: 'rejected',
      pendingUid: 'uid@example.com',
      pendingUin: 'uin-rejected',
    });
    const invited = await createEnrollment({ courseInstance, pendingUid: 'absent@example.com' });

    const otherOperation = await createOperation([]);
    const operation = await createOperation([
      makeMember('new'),
      makeMember('left', { uin: left.user.uin! }),
      makeMember('rejected'),
    ]);
    const changes = [
      reviewed('invite', 'new', null),
      reviewed('invite', 'left', left.enrollment),
      reviewed('offer_reinvite', 'rejected', rejected),
      reviewed('cancel_invitation', null, invited),
      reviewed('cancel_invitation', null, reinvited.enrollment),
      reviewed('remove', null, joined.enrollment),
    ];
    const result = await apply(operation.id, changes);

    assert.deepEqual(result, {
      invitedCount: 3,
      removedCount: 2,
      deletedInvitationCount: 1,
      staleKeys: [],
    });

    const enrollments = await selectEnrollments();
    expect(enrollments.get(left.enrollment.id)).toMatchObject({
      status: 'invited',
      user_id: left.user.id,
      lti13_course_instance_id: link.id,
      pending_uin: null,
      pending_lti13_sub: null,
    });
    expect(enrollments.get(rejected.id)).toMatchObject({
      status: 'invited',
      user_id: null,
      lti13_course_instance_id: link.id,
      pending_uid: 'uid@example.com',
      pending_uin: 'uin-rejected',
      pending_lti13_sub: 'rejected',
      pending_name: 'LMS rejected',
    });
    for (const { enrollment } of [joined, reinvited]) {
      expect(enrollments.get(enrollment.id)).toMatchObject({
        status: 'removed',
        removed_by_roster: true,
      });
    }
    assert.isFalse(enrollments.has(invited.id));
    expect([...enrollments.values()].find((row) => row.pending_uin === 'uin-new')).toMatchObject({
      status: 'invited',
      is_guest: false,
      lti13_course_instance_id: link.id,
      pending_lti13_sub: 'new',
      pending_email: 'new@example.com',
    });

    expect(await selectOperation(operation.id)).toMatchObject({
      status: 'applied',
      review_decisions: { schema_version: 1, changes },
    });
    assert.equal((await selectOperation(otherOperation.id)).status, 'invalidated');
    assert.isNotNull(
      await queryScalar(
        sql.select_roster_last_synced_at,
        { id: link.id },
        DateFromISOString.nullable(),
      ),
    );

    const auditEvents = await queryRows(
      sql.select_audit_events,
      { operation_id: operation.id },
      AuditEventSchema,
    );
    assert.sameMembers(
      auditEvents.map((event) => event.action_detail),
      [
        'invited_by_lti13_roster_sync',
        'invited_by_lti13_roster_sync',
        'invited_by_lti13_roster_sync',
        'removed_by_lti13_roster_sync',
        'removed_by_lti13_roster_sync',
        'invitation_deleted_by_lti13_roster_sync',
      ],
    );
    assert.isTrue(auditEvents.every((event) => event.agent_user_id === instructor.id));
  });

  it('skips changes that were not approved or are out of date', async () => {
    const skipped = await enroll('joined');
    const stale = await enroll('joined');
    const unreviewed = await enroll('joined');
    const operation = await createOperation([makeMember('skipped')]);

    await setEnrollmentStatus({
      enrollment: stale.enrollment,
      status: 'blocked',
      authzData,
      requiredRole: ['Student Data Editor'],
    });
    const result = await apply(operation.id, [
      reviewed('invite', 'skipped', null, false),
      reviewed('remove', null, skipped.enrollment, false),
      reviewed('remove', null, stale.enrollment),
    ]);

    assert.deepEqual(result, {
      invitedCount: 0,
      removedCount: 0,
      deletedInvitationCount: 0,
      staleKeys: [`enrollment-${stale.enrollment.id}`],
    });
    const enrollments = await selectEnrollments();
    assert.equal(enrollments.size, 3);
    assert.equal(enrollments.get(skipped.enrollment.id)?.status, 'joined');
    assert.equal(enrollments.get(stale.enrollment.id)?.status, 'blocked');
    assert.equal(enrollments.get(unreviewed.enrollment.id)?.status, 'joined');
  });

  it('does not invite someone who became course staff after the review', async () => {
    const operation = await createOperation([makeMember('new-staff')]);
    await insertCoursePermissionsByUserUid({
      course_id: courseInstance.course_id,
      uid: 'new-staff@example.com',
      course_role: 'Viewer',
      authn_user_id: instructor.id,
    });

    const result = await apply(operation.id, [reviewed('invite', 'new-staff', null)]);

    assert.equal(result.invitedCount, 0);
    assert.deepEqual(result.staleKeys, ['member-new-staff']);
    assert.equal((await selectEnrollments()).size, 0);
  });

  it('never makes a change that the sync rules do not allow', async () => {
    const removed = await enroll('removed');
    const joined = await enroll('joined');
    const operation = await createOperation([
      makeMember('removed', { uin: removed.user.uin! }),
      makeMember('joined', { uin: joined.user.uin! }),
    ]);

    const result = await apply(operation.id, [
      reviewed('invite', 'removed', removed.enrollment),
      reviewed('remove', null, joined.enrollment),
    ]);

    assert.lengthOf(result.staleKeys, 2);
    const enrollments = await selectEnrollments();
    assert.equal(enrollments.get(removed.enrollment.id)?.status, 'removed');
    assert.equal(enrollments.get(joined.enrollment.id)?.status, 'joined');
  });

  it("merges a returning student's leftover invitation", async () => {
    const { user, enrollment } = await enroll('left');
    const pending = await createEnrollment({ courseInstance, pendingUin: user.uin });
    await execute(sql.insert_label_enrollment, {
      course_instance_id: courseInstance.id,
      enrollment_id: pending.id,
    });
    const operation = await createOperation([makeMember('left', { uin: user.uin! })]);

    const result = await apply(operation.id, [reviewed('invite', 'left', enrollment)]);

    assert.equal(result.invitedCount, 1);
    const enrollments = await selectEnrollments();
    assert.deepEqual([...enrollments.keys()], [enrollment.id]);
    assert.equal(enrollments.get(enrollment.id)?.status, 'invited');
    assert.deepEqual(await queryScalars(sql.select_labeled_enrollment_ids, IdSchema), [
      enrollment.id,
    ]);
  });

  it('only re-invites a returning student who rejected an invitation if asked to', async () => {
    const { user, enrollment } = await enroll('left');
    const rejected = await createEnrollment({
      courseInstance,
      status: 'rejected',
      pendingUin: user.uin,
    });
    const members = [makeMember('returning', { uin: user.uin! })];

    const operation = await createOperation(members);
    const result = await apply(operation.id, [reviewed('invite', 'returning', enrollment)]);
    assert.deepEqual(result.staleKeys, ['member-returning']);
    assert.sameMembers([...(await selectEnrollments()).keys()], [enrollment.id, rejected.id]);

    const secondOperation = await createOperation(members);
    await apply(secondOperation.id, [reviewed('offer_reinvite', 'returning', enrollment)]);
    const enrollments = await selectEnrollments();
    assert.deepEqual([...enrollments.keys()], [enrollment.id]);
    assert.equal(enrollments.get(enrollment.id)?.status, 'invited');
  });

  it('refuses to apply an expired review, or the same review twice', async () => {
    const { enrollment } = await enroll('joined');
    const changes = [reviewed('remove', null, enrollment)];

    const expired = await createOperation([]);
    await execute(sql.age_operation, { id: expired.id });
    await expect(apply(expired.id, changes)).rejects.toMatchObject({ reason: 'review_expired' });
    assert.equal((await selectOperation(expired.id)).status, 'invalidated');
    assert.equal((await selectEnrollments()).get(enrollment.id)?.status, 'joined');

    const operation = await createOperation([]);
    await apply(operation.id, changes);
    await expect(apply(operation.id, changes)).rejects.toMatchObject({ reason: 'review_closed' });
    assert.equal((await selectOperation(operation.id)).status, 'applied');
  });

  it('changes nothing if any change fails', async () => {
    const { enrollment } = await enroll('joined');
    // This UIN belongs to a different student on the roster, so they can't be invited with it.
    await createEnrollment({
      courseInstance,
      pendingUin: 'uin-conflict',
      pendingLti13Sub: 'other',
      lti13CourseInstanceId: link.id,
    });
    const operation = await createOperation([makeMember('other'), makeMember('conflict')]);

    await expect(
      apply(operation.id, [
        reviewed('remove', null, enrollment),
        reviewed('invite', 'conflict', null),
      ]),
    ).rejects.toThrow(/duplicate key/);

    assert.equal((await selectEnrollments()).get(enrollment.id)?.status, 'joined');
    assert.equal((await selectOperation(operation.id)).status, 'failed');
  });
});
