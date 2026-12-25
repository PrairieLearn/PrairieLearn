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
  if (enrollment === null) return onRoster ? 'invite' : 'none';
  if (enrollment.is_guest) return 'none';

  switch (enrollment.status) {
    case 'joined':
      return onRoster ? 'none' : 'remove';
    case 'invited':
      return onRoster ? 'none' : 'cancel_invitation';
    case 'left':
      return onRoster ? 'invite' : 'none';
    case 'removed':
      if (!onRoster) return 'none';
      return enrollment.removed_by_roster ? 'invite' : 'keep_out';
    case 'rejected':
      return onRoster ? 'offer_reinvite' : 'none';
    case 'blocked':
      return onRoster ? 'keep_out' : 'none';
    default:
      assertNever(enrollment.status);
  }
}
