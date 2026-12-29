import type { EnumEnrollmentStatus } from '../../../lib/db-types.js';
import { getRosterSyncAction } from '../../../lib/enrollment/roster-sync-rules.js';
import type { SyncLabelUpdate } from '../instructorStudents.shared.js';

export interface StudentSyncItem {
  uid: string;
  currentStatus: EnumEnrollmentStatus | null;
  enrollmentId: string | null;
  name?: string | null;
  labelUpdate?: SyncLabelUpdate;
}

export interface SyncPreview {
  toInvite: StudentSyncItem[];
  /** Students on the list who rejected an invitation. Only re-invite them if the instructor asks. */
  toReinvite: StudentSyncItem[];
  toCancelInvitation: StudentSyncItem[];
  toRemove: StudentSyncItem[];
  toUpdateLabels: StudentSyncItem[];
  /** Students on the list who stay out because an instructor removed or blocked them. */
  keptOut: StudentSyncItem[];
  unchangedCount: number;
}

export interface SyncEnrollmentInfo {
  student_label_ids: string[];
  enrollment: {
    id: string;
    status: EnumEnrollmentStatus;
    is_guest: boolean;
    removed_by_roster: boolean;
    pending_uid: string | null;
  };
  user: {
    uid: string;
    name: string | null;
  } | null;
}

/**
 * Computes the diff between the input student list and the current enrollments,
 * using the rules in `getRosterSyncAction`.
 */
export function computeSyncDiff(
  inputUids: string[],
  currentEnrollments: SyncEnrollmentInfo[],
  labelsByUid = new Map<string, string[] | undefined>(),
): SyncPreview {
  const inputUidSet = new Set(inputUids);
  const currentUidMap = new Map<string, SyncEnrollmentInfo>();

  for (const student of currentEnrollments) {
    const uid = student.user?.uid ?? student.enrollment.pending_uid;
    if (uid) {
      currentUidMap.set(uid, student);
    }
  }

  const toInvite: StudentSyncItem[] = [];
  const toReinvite: StudentSyncItem[] = [];
  const toCancelInvitation: StudentSyncItem[] = [];
  const toRemove: StudentSyncItem[] = [];
  const toUpdateLabels: StudentSyncItem[] = [];
  const keptOut: StudentSyncItem[] = [];
  let unchangedCount = 0;

  for (const uid of inputUids) {
    const existing = currentUidMap.get(uid);
    const labelIds = labelsByUid.get(uid);
    const labelUpdate =
      labelIds === undefined
        ? undefined
        : {
            uid,
            expected: existing
              ? {
                  enrollmentId: existing.enrollment.id,
                  status: existing.enrollment.status,
                  labelIds: existing.student_label_ids,
                }
              : null,
            labelIds,
          };
    const item: StudentSyncItem = {
      uid,
      currentStatus: existing?.enrollment.status ?? null,
      enrollmentId: existing?.enrollment.id ?? null,
      name: existing?.user?.name,
      labelUpdate,
    };
    const action = getRosterSyncAction({
      enrollment: existing?.enrollment ?? null,
      onRoster: true,
    });
    if (action === 'invite') {
      toInvite.push(item);
    } else if (action === 'offer_reinvite') {
      toReinvite.push(item);
    } else if (action === 'keep_out') {
      keptOut.push(item);
    } else if (
      existing &&
      !existing.enrollment.is_guest &&
      labelUpdate &&
      (new Set(labelUpdate.labelIds).size !== new Set(existing.student_label_ids).size ||
        labelUpdate.labelIds.some((id) => !existing.student_label_ids.includes(id)))
    ) {
      toUpdateLabels.push(item);
    } else {
      unchangedCount++;
    }
  }

  for (const student of currentUidMap.values()) {
    const uid = student.user?.uid ?? student.enrollment.pending_uid;
    if (uid && !inputUidSet.has(uid)) {
      const item: StudentSyncItem = {
        uid: student.user?.uid ?? student.enrollment.pending_uid ?? uid,
        currentStatus: student.enrollment.status,
        enrollmentId: student.enrollment.id,
        name: student.user?.name,
      };

      const action = getRosterSyncAction({ enrollment: student.enrollment, onRoster: false });
      if (action === 'cancel_invitation') {
        toCancelInvitation.push(item);
      } else if (action === 'remove') {
        toRemove.push(item);
      }
    }
  }

  return {
    toInvite,
    toReinvite,
    toCancelInvitation,
    toRemove,
    toUpdateLabels,
    keptOut,
    unchangedCount,
  };
}
