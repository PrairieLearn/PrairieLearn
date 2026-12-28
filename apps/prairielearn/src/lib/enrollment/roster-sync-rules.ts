import { assertNever } from '@prairielearn/utils';

import type { Enrollment } from '../db-types.js';

export type RosterSyncAction =
  | 'cancel_invitation'
  | 'invite'
  /** Only invite the student if an instructor explicitly chooses to. */
  | 'offer_reinvite'
  /** The student is on the roster, but an instructor decided to keep them out. */
  | 'keep_out'
  | 'remove'
  | 'none';

/**
 * Decides what a roster sync should do with one student. This doesn't depend on
 * where the roster came from, so every kind of sync should use it.
 *
 * A sync follows the roster until a person decides otherwise. Once an
 * instructor removes or blocks a student, or a student rejects an invitation,
 * only a person can change that. Syncs never move anyone directly to `joined`.
 */
export function getRosterSyncAction({
  enrollment,
  onRoster,
}: {
  /** The student's current enrollment, or null if they don't have one. */
  enrollment: Pick<Enrollment, 'is_guest' | 'removed_by_roster' | 'status'> | null;
  onRoster: boolean;
}): RosterSyncAction {
  if (enrollment?.is_guest) return 'none';

  const status = enrollment?.status ?? 'not_enrolled';
  const roster = onRoster ? 'on_roster' : 'off_roster';
  const state = `${status}:${roster}` as const;

  switch (state) {
    case 'not_enrolled:on_roster':
    case 'left:on_roster':
      return 'invite';
    case 'removed:on_roster':
      return enrollment?.removed_by_roster ? 'invite' : 'keep_out';
    case 'blocked:on_roster':
      return 'keep_out';
    case 'rejected:on_roster':
      return 'offer_reinvite';
    case 'invited:on_roster':
    case 'joined:on_roster':
      return 'none';

    case 'invited:off_roster':
      return 'cancel_invitation';
    case 'joined:off_roster':
      return 'remove';
    case 'not_enrolled:off_roster':
    case 'left:off_roster':
    case 'removed:off_roster':
    case 'rejected:off_roster':
    case 'blocked:off_roster':
      return 'none';

    default:
      assertNever(state);
  }
}
