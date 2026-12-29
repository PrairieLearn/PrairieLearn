import { describe, expect, it } from 'vitest';

import type { EnumEnrollmentStatus } from '../../../lib/db-types.js';

import {
  type StudentSyncItem,
  type SyncEnrollmentInfo,
  computeSyncDiff,
} from './sync-students-diff.js';

function makeEnrollment({
  status,
  uid = null,
  pendingUid = null,
  name = null,
}: {
  status: EnumEnrollmentStatus;
  uid?: string | null;
  pendingUid?: string | null;
  name?: string | null;
}): SyncEnrollmentInfo {
  return {
    student_label_ids: [],
    enrollment: {
      id: `${uid ?? pendingUid ?? status}-id`,
      status,
      is_guest: false,
      removed_by_roster: false,
      pending_uid: pendingUid,
    },
    user: uid ? { uid, name } : null,
  };
}

describe('computeSyncDiff', () => {
  it('sorts students on the list by whether a sync may invite them', () => {
    const removedBySync = makeEnrollment({ status: 'removed', uid: 'removed-by-sync@example.com' });
    removedBySync.enrollment.removed_by_roster = true;
    const students = [
      removedBySync,
      makeEnrollment({ status: 'left', uid: 'left@example.com' }),
      makeEnrollment({ status: 'rejected', pendingUid: 'rejected@example.com' }),
      makeEnrollment({ status: 'removed', uid: 'removed@example.com' }),
      makeEnrollment({ status: 'blocked', uid: 'blocked@example.com' }),
    ];

    const diff = computeSyncDiff(
      students.map((student) => student.user?.uid ?? student.enrollment.pending_uid!),
      students,
    );

    const uids = (items: StudentSyncItem[]) => items.map((item) => item.uid);
    expect(uids(diff.toInvite)).toEqual(['removed-by-sync@example.com', 'left@example.com']);
    expect(uids(diff.toReinvite)).toEqual(['rejected@example.com']);
    expect(uids(diff.keptOut)).toEqual(['removed@example.com', 'blocked@example.com']);
    expect(diff.unchangedCount).toBe(0);
  });

  it('leaves rejected students alone when they are not on the list', () => {
    const diff = computeSyncDiff(
      ['new@example.com'],
      [
        makeEnrollment({ status: 'invited', pendingUid: 'invited@example.com' }),
        makeEnrollment({ status: 'rejected', pendingUid: 'rejected@example.com' }),
      ],
    );

    expect(diff.toCancelInvitation.map((item) => item.uid)).toEqual(['invited@example.com']);
    expect(diff.toRemove).toEqual([]);
  });

  it('counts unchanged students who are already joined or invited', () => {
    const diff = computeSyncDiff(
      ['joined@example.com', 'invited@example.com', 'new@example.com'],
      [
        makeEnrollment({ status: 'joined', uid: 'joined@example.com' }),
        makeEnrollment({ status: 'invited', uid: 'invited@example.com' }),
      ],
    );

    expect(diff.unchangedCount).toBe(2);
    expect(diff.toInvite).toHaveLength(1);
    expect(diff.toInvite[0].uid).toBe('new@example.com');
  });
});

it('ignores label ordering when comparing student labels', () => {
  const student = {
    ...makeEnrollment({ status: 'joined', uid: 'a@example.com' }),
    student_label_ids: ['1', '2'],
  };
  const unchanged = computeSyncDiff(
    ['a@example.com'],
    [student],
    new Map([['a@example.com', ['2', '1']]]),
  );
  expect(unchanged.toUpdateLabels).toEqual([]);
  expect(unchanged.unchangedCount).toBe(1);
});
