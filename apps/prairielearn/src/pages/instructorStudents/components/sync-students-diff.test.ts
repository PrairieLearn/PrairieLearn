import { describe, expect, it } from 'vitest';

import type { EnumEnrollmentStatus } from '../../../lib/db-types.js';

import { type SyncEnrollmentInfo, computeSyncDiff } from './sync-students-diff.js';

function makeEnrollment({
  status,
  uid = null,
  pendingUid = null,
  name = null,
  isGuest = false,
}: {
  status: EnumEnrollmentStatus;
  isGuest?: boolean;
  uid?: string | null;
  pendingUid?: string | null;
  name?: string | null;
}): SyncEnrollmentInfo {
  return {
    student_label_ids: [],
    enrollment: {
      id: `${uid ?? pendingUid ?? status}-id`,
      status,
      is_guest: isGuest,
      pending_uid: pendingUid,
    },
    user: uid ? { uid, name } : null,
  };
}

describe('computeSyncDiff', () => {
  it('still invites blocked and removed enrollments that are on the student list', () => {
    const diff = computeSyncDiff(
      ['blocked@example.com', 'removed@example.com'],
      [
        makeEnrollment({ status: 'blocked', uid: 'blocked@example.com' }),
        makeEnrollment({ status: 'removed', uid: 'removed@example.com' }),
      ],
    );

    expect(diff.toInvite).toEqual([
      {
        uid: 'blocked@example.com',
        currentStatus: 'blocked',
        enrollmentId: 'blocked@example.com-id',
        name: null,
      },
      {
        uid: 'removed@example.com',
        currentStatus: 'removed',
        enrollmentId: 'removed@example.com-id',
        name: null,
      },
    ]);
    expect(diff.toCancelInvitation).toEqual([]);
    expect(diff.toRemove).toEqual([]);
    expect(diff.unchangedCount).toBe(0);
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

  it('never changes guests, whether or not they are on the student list', () => {
    const onList = ['removed', 'blocked', 'left', 'joined'] as const;
    const offList = ['joined', 'invited', 'rejected', 'removed'] as const;
    const diff = computeSyncDiff(
      onList.map((status) => `on-${status}@example.com`),
      [
        ...onList.map((status) =>
          makeEnrollment({ status, uid: `on-${status}@example.com`, isGuest: true }),
        ),
        ...offList.map((status) =>
          makeEnrollment({ status, pendingUid: `off-${status}@example.com`, isGuest: true }),
        ),
      ],
      new Map([['on-joined@example.com', ['1']]]),
    );

    // The removed guest who is not on the list has nothing to be left alone from.
    expect(diff).toEqual({
      toInvite: [],
      toCancelInvitation: [],
      toRemove: [],
      toUpdateLabels: [],
      unchangedCount: 0,
      ignoredGuestCount: 7,
    });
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
