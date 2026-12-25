import { describe, expect, it } from 'vitest';

import { type EnumEnrollmentStatus, EnumEnrollmentStatusSchema } from '../db-types.js';

import { type RosterSyncAction, getRosterSyncAction } from './roster-sync-rules.js';

describe('getRosterSyncAction', () => {
  it.each<{
    status: EnumEnrollmentStatus | null;
    removedByRoster?: boolean;
    onRoster: RosterSyncAction;
    offRoster: RosterSyncAction;
  }>([
    { status: null, onRoster: 'invite', offRoster: 'none' },
    { status: 'invited', onRoster: 'none', offRoster: 'cancel_invitation' },
    { status: 'joined', onRoster: 'none', offRoster: 'remove' },
    { status: 'left', onRoster: 'invite', offRoster: 'none' },
    { status: 'removed', removedByRoster: true, onRoster: 'invite', offRoster: 'none' },
    { status: 'removed', removedByRoster: false, onRoster: 'keep_out', offRoster: 'none' },
    { status: 'rejected', onRoster: 'offer_reinvite', offRoster: 'none' },
    { status: 'blocked', onRoster: 'keep_out', offRoster: 'none' },
  ])(
    'handles status $status (removed by roster: $removedByRoster)',
    ({ status, removedByRoster = false, onRoster, offRoster }) => {
      const enrollment =
        status === null ? null : { status, is_guest: false, removed_by_roster: removedByRoster };
      expect(getRosterSyncAction({ enrollment, onRoster: true })).toBe(onRoster);
      expect(getRosterSyncAction({ enrollment, onRoster: false })).toBe(offRoster);
    },
  );

  it.each(EnumEnrollmentStatusSchema.options)('ignores %s guests', (status) => {
    const enrollment = { status, is_guest: true, removed_by_roster: false };
    expect(getRosterSyncAction({ enrollment, onRoster: true })).toBe('none');
    expect(getRosterSyncAction({ enrollment, onRoster: false })).toBe('none');
  });
});
