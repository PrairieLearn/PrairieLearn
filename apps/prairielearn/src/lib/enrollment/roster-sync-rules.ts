import { assertNever } from '@prairielearn/utils';

import type { Enrollment } from '../db-types.js';

export type RosterSyncAction =
  | 'cancel_invitation'
  | 'invite'
  /** Only invite the student if an instructor explicitly chooses to. */
  | 'offer_reinvite'
  /**
   * The student is on the roster, but an instructor removed or blocked them, so
   * a sync doesn't invite them.
   */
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
  const state = `${roster}:${status}` as const;

  switch (state) {
    case 'on_roster:not_enrolled':
    case 'on_roster:left':
      return 'invite';
    case 'on_roster:removed':
      return enrollment?.removed_by_roster ? 'invite' : 'keep_out';
    case 'on_roster:blocked':
      return 'keep_out';
    case 'on_roster:rejected':
      return 'offer_reinvite';
    case 'on_roster:invited':
    case 'on_roster:joined':
      return 'none';

    case 'off_roster:invited':
      return 'cancel_invitation';
    case 'off_roster:joined':
      return 'remove';
    case 'off_roster:not_enrolled':
    case 'off_roster:left':
    case 'off_roster:removed':
    case 'off_roster:rejected':
    case 'off_roster:blocked':
      return 'none';

    default:
      assertNever(state);
  }
}
