import { afterAll, assert, beforeAll, beforeEach, describe, it } from 'vitest';

import { execute, loadSqlEquiv, queryRow } from '@prairielearn/postgres';

import {
  type CourseInstance,
  type Lti13CourseInstance,
  Lti13CourseInstanceSchema,
  type Lti13Instance,
  Lti13InstanceSchema,
} from '../../lib/db-types.js';
import { selectCourseInstanceById } from '../../models/course-instances.js';
import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';
import * as helperCourse from '../../tests/helperCourse.js';
import * as helperDb from '../../tests/helperDb.js';
import { createEnrollment, createUser } from '../../tests/utils/enrollment-identity.js';
import { insertLti13User } from '../models/lti13-user.js';

import {
  type RosterSyncPreviewItem,
  makeRosterSyncPreview,
  selectRosterSyncChanges,
} from './lti13-roster-sync-preview.js';
import type { RosterSyncSnapshot } from './lti13-roster-sync-snapshot.js';

const sql = loadSqlEquiv(import.meta.url);

type RosterMember = RosterSyncSnapshot['roster']['members'][number];

function makeMember(sub: string, member: Partial<RosterMember> = {}): RosterMember {
  return { sub, uin: `uin-${sub}`, name: `LMS ${sub}`, email: `${sub}@example.com`, ...member };
}

function enrollmentIds(items: RosterSyncPreviewItem[]) {
  return items.map((item) => item.enrollmentId);
}

describe('makeRosterSyncPreview', () => {
  let courseInstance: CourseInstance;
  let lti13Instance: Lti13Instance;
  let link: Lti13CourseInstance;

  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse();
    courseInstance = await selectCourseInstanceById('1');
    await execute(sql.update_uid_regexp, { institution_id: '1' });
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
    await execute(sql.delete_enrollments, { course_instance_id: courseInstance.id });
  });

  async function preview(members: RosterMember[]) {
    return makeRosterSyncPreview(
      await selectRosterSyncChanges({
        course_instance_id: courseInstance.id,
        instance: { lti13_instance: lti13Instance, lti13_course_instance: link },
        snapshot: {
          roster: { schema_version: 1, members },
          roster_data: { schema_version: 1, pages: [] },
        },
      }),
    );
  }

  it('matches students by LMS account, UIN, and UID', async () => {
    const [bySub, byUin] = await Promise.all([
      createUser({ prefix: 'by-sub' }),
      createUser({ prefix: 'by-uin' }),
    ]);
    await insertLti13User({ user_id: bySub.id, lti13_instance_id: lti13Instance.id, sub: 'sub' });
    for (const user of [bySub, byUin]) {
      await createEnrollment({
        courseInstance,
        userId: user.id,
        status: 'joined',
        firstJoinedAt: new Date(),
      });
    }
    await createEnrollment({ courseInstance, pendingUin: 'pending-uin' });
    await createEnrollment({
      courseInstance,
      pendingUin: 'old-uin',
      pendingLti13Sub: 'pending-sub',
      lti13CourseInstanceId: link.id,
    });
    await createEnrollment({ courseInstance, pendingUid: 'pending-uid@example.com' });

    const result = await preview([
      makeMember('sub'),
      makeMember('uin', { uin: byUin.uin! }),
      makeMember('has-pending-uin', { uin: 'pending-uin' }),
      makeMember('pending-sub'),
      makeMember('has-pending-uid', { email: 'pending-uid@example.com' }),
    ]);

    assert.equal(result.unchangedCount, 5);
    assert.isEmpty(result.toInvite);
    assert.isEmpty(result.toRemove);
    assert.isEmpty(result.toCancelInvitation);
  });

  it('does not match an email that several LMS accounts share', async () => {
    const invitation = await createEnrollment({
      courseInstance,
      pendingUid: 'shared@example.com',
    });

    const result = await preview([
      makeMember('one', { email: 'shared@example.com' }),
      makeMember('two', { email: 'shared@example.com' }),
    ]);

    assert.lengthOf(result.toInvite, 2);
    assert.deepEqual(enrollmentIds(result.toCancelInvitation), [invitation.id]);
  });

  it('lists one change for a student with several enrollments', async () => {
    const user = await createUser({ prefix: 'several' });
    const left = await createEnrollment({
      courseInstance,
      userId: user.id,
      status: 'left',
      firstJoinedAt: new Date(),
    });
    await createEnrollment({ courseInstance, pendingUin: user.uin });

    const result = await preview([makeMember('several', { uin: user.uin! })]);

    assert.deepEqual(enrollmentIds(result.toInvite), [left.id]);
    assert.isEmpty(result.toCancelInvitation);
  });

  it('never changes guests, even if they also have an invitation', async () => {
    const user = await createUser({ prefix: 'guest' });
    await createEnrollment({
      courseInstance,
      userId: user.id,
      status: 'left',
      firstJoinedAt: new Date(),
    });
    await createEnrollment({ courseInstance, pendingUid: user.uid, isGuest: true });

    const onRoster = await preview([makeMember('guest', { uin: user.uin! })]);
    assert.isEmpty(onRoster.toInvite);
    assert.equal(onRoster.unchangedCount, 1);

    const offRoster = await preview([]);
    assert.isEmpty(offRoster.toCancelInvitation);
  });

  it('never invites course staff, including those without a UIN yet', async () => {
    const [bySub, byUin] = await Promise.all([
      createUser({ prefix: 'staff-by-sub' }),
      createUser({ prefix: 'staff-by-uin' }),
    ]);
    await insertLti13User({
      user_id: bySub.id,
      lti13_instance_id: lti13Instance.id,
      sub: 'staff-sub',
    });
    for (const uid of [bySub.uid, byUin.uid, 'staff-by-email@example.com']) {
      await insertCoursePermissionsByUserUid({
        course_id: courseInstance.course_id,
        uid,
        course_role: 'Viewer',
        authn_user_id: '1',
      });
    }
    const rejected = await createEnrollment({
      courseInstance,
      status: 'rejected',
      pendingUin: 'uin-staff-sub',
    });

    const result = await preview([
      makeMember('staff-sub'),
      makeMember('staff-uin', { uin: byUin.uin! }),
      makeMember('staff-email', { email: 'staff-by-email@example.com' }),
    ]);

    assert.isEmpty(result.toInvite);
    assert.isEmpty(result.toReinvite);
    assert.sameMembers(enrollmentIds(result.skippedStaff), [rejected.id, null, null]);
    assert.equal(result.unchangedCount, 0);
  });

  it('sorts students into the changes that an instructor reviews', async () => {
    async function enroll(status: 'joined' | 'blocked' | 'removed') {
      const user = await createUser({ prefix: status });
      const enrollment = await createEnrollment({
        courseInstance,
        userId: user.id,
        status,
        firstJoinedAt: new Date(),
      });
      return { enrollment, member: makeMember(user.uid, { uin: user.uin! }) };
    }
    const offRoster = await enroll('joined');
    const blocked = await enroll('blocked');
    const removed = await enroll('removed');
    const rejected = await createEnrollment({
      courseInstance,
      status: 'rejected',
      pendingUin: 'uin-rejected',
    });
    const invited = await createEnrollment({ courseInstance, pendingUid: 'invited@example.com' });

    const result = await preview([
      makeMember('new'),
      makeMember('rejected'),
      blocked.member,
      removed.member,
    ]);

    assert.deepEqual(
      result.toInvite.map(({ enrollmentId, name, uid }) => ({ enrollmentId, name, uid })),
      [{ enrollmentId: null, name: 'LMS new', uid: 'new@example.com' }],
    );
    assert.deepEqual(enrollmentIds(result.toReinvite), [rejected.id]);
    assert.deepEqual(enrollmentIds(result.toRemove), [offRoster.enrollment.id]);
    assert.deepEqual(enrollmentIds(result.toCancelInvitation), [invited.id]);
    assert.sameMembers(enrollmentIds(result.keptOut), [
      blocked.enrollment.id,
      removed.enrollment.id,
    ]);
    assert.equal(result.removableCount, 2);
  });
});
