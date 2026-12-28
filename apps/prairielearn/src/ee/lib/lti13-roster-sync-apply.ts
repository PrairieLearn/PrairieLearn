import { loadSqlEquiv, queryRows } from '@prairielearn/postgres';

import { type AuthzDataWithEffectiveUser, assertHasRole } from '../../lib/authz-data-lib.js';
import { type Enrollment, EnrollmentSchema } from '../../lib/db-types.js';
import { runWithExclusiveEnrollmentBarrier } from '../../lib/enrollment/barrier.js';
import { mergePendingEnrollments } from '../../lib/enrollment/reconciliation.js';
import { invalidateAssessmentStatisticsForCourseInstance } from '../../models/assessment.js';
import { insertAuditEvents } from '../../models/audit-event.js';
import type { SupportedActionsForTable } from '../../models/audit-event.types.js';
import {
  closePendingLti13RosterSyncOperation,
  markLti13RosterSyncOperationApplied,
  selectAndLockOptionalManualLti13RosterSyncOperation,
} from '../models/lti13-roster-sync-operation.js';

import {
  type RosterSyncChange,
  getRosterSyncChangeKey,
  selectRosterSyncChanges,
} from './lti13-roster-sync-preview.js';
import {
  type RosterSyncReviewedChange,
  RosterSyncSnapshotSchema,
} from './lti13-roster-sync-snapshot.js';
import {
  RosterSyncError,
  getRosterSyncIneligibility,
  isRosterSyncReviewExpired,
  selectLti13Links,
} from './lti13-roster-sync.js';

const sql = loadSqlEquiv(import.meta.url);

interface AppliedRosterSync {
  invitedCount: number;
  removedCount: number;
  deletedInvitationCount: number;
  /**
   * The keys of approved changes that weren't made because the student's enrollment changed after
   * the instructor loaded the review.
   */
  staleKeys: string[];
}

function matchesReview(change: RosterSyncChange, reviewed: RosterSyncReviewedChange): boolean {
  return (
    change.action === reviewed.action &&
    (change.current?.enrollment.id ?? null) === (reviewed.enrollment?.id ?? null) &&
    (change.current?.enrollment.status ?? null) === (reviewed.enrollment?.status ?? null)
  );
}

async function applyChanges({
  changes,
  operationId,
  course_instance_id,
  lti13_course_instance_id,
  authzData,
}: {
  changes: RosterSyncChange[];
  operationId: string;
  course_instance_id: string;
  lti13_course_instance_id: string;
  authzData: AuthzDataWithEffectiveUser;
}) {
  const actor = {
    agentUserId: authzData.user.id,
    agentAuthnUserId: authzData.authn_user.id,
  };
  const oldEnrollments = new Map(
    changes.flatMap(({ current }) =>
      current ? [[current.enrollment.id, current.enrollment]] : [],
    ),
  );
  const auditChanges = async (
    action: 'insert' | 'update' | 'delete',
    actionDetail: SupportedActionsForTable<'enrollments'>,
    enrollments: Enrollment[],
  ) => {
    await insertAuditEvents(
      enrollments.map((enrollment) => ({
        ...actor,
        tableName: 'enrollments',
        action,
        actionDetail,
        rowId: enrollment.id,
        oldRow: oldEnrollments.get(enrollment.id) ?? null,
        newRow: action === 'delete' ? null : enrollment,
        subjectUserId: enrollment.user_id,
        courseInstanceId: enrollment.course_instance_id,
        context: { lti13_roster_sync_operation_id: operationId },
      })),
    );
  };

  const toInsert: RosterSyncChange[] = [];
  const toInvite: { change: RosterSyncChange; enrollment: Enrollment }[] = [];
  const toRemove: Enrollment[] = [];
  const toDelete: Enrollment[] = [];
  for (const change of changes) {
    const enrollment = change.current?.enrollment;
    if (!enrollment) {
      toInsert.push(change);
    } else if (change.identity) {
      toInvite.push({ change, enrollment });
    } else if (enrollment.user_id === null) {
      toDelete.push(enrollment);
    } else {
      toRemove.push(enrollment);
    }
  }

  // Merge before inviting, since a redundant enrollment can hold the student's pending identity.
  for (const { change, enrollment } of toInvite) {
    if (change.others.length === 0) continue;
    await mergePendingEnrollments({
      actor,
      survivor: enrollment,
      redundantEnrollments: change.others,
    });
  }

  const memberParams = (invited: RosterSyncChange[]) => {
    const members = invited.map(({ identity }) => identity!.member);
    return {
      lti13_course_instance_id,
      subs: members.map((member) => member.sub),
      uins: members.map((member) => member.uin),
      names: members.map((member) => member.name),
      emails: members.map((member) => member.email),
    };
  };

  const invited = await queryRows(
    sql.invite_existing_enrollments,
    {
      ...memberParams(toInvite.map(({ change }) => change)),
      enrollment_ids: toInvite.map(({ enrollment }) => enrollment.id),
      first_joined_ats: toInvite.map(({ change, enrollment }) =>
        [enrollment, ...change.others]
          .flatMap(({ first_joined_at }) => (first_joined_at ? [first_joined_at] : []))
          .reduce<Date | null>((min, date) => (min && min < date ? min : date), null),
      ),
    },
    EnrollmentSchema,
  );
  await auditChanges('update', 'invited_by_lti13_roster_sync', invited);

  const inserted = await queryRows(
    sql.insert_invited_enrollments,
    { ...memberParams(toInsert), course_instance_id },
    EnrollmentSchema,
  );
  await auditChanges('insert', 'invited_by_lti13_roster_sync', inserted);

  const removed = await queryRows(
    sql.remove_enrollments,
    { enrollment_ids: toRemove.map((enrollment) => enrollment.id) },
    EnrollmentSchema,
  );
  await auditChanges('update', 'removed_by_lti13_roster_sync', removed);

  const deleted = await queryRows(
    sql.delete_invitations,
    { enrollment_ids: toDelete.map((enrollment) => enrollment.id) },
    EnrollmentSchema,
  );
  await auditChanges('delete', 'invitation_deleted_by_lti13_roster_sync', deleted);

  if (toRemove.some((enrollment) => enrollment.status === 'joined')) {
    await invalidateAssessmentStatisticsForCourseInstance({ course_instance_id });
  }

  return {
    invitedCount: invited.length + inserted.length,
    removedCount: removed.length,
    deletedInvitationCount: deleted.length,
  };
}

/**
 * Applies the changes that an instructor approved, all in one transaction. The changes are worked
 * out again from the stored roster and the current enrollments, and an approved change is only
 * made if it's still the same as when the instructor reviewed it.
 *
 * Throws a `RosterSyncError` if the review can't be applied. After any other error, the operation
 * is marked as failed and the instructor must fetch the roster again.
 *
 * Don't call this in a transaction.
 */
export async function applyReviewedRosterSync({
  operation_id,
  course_instance_id,
  reviewedChanges,
  authzData,
  requiredRole,
}: {
  operation_id: string;
  course_instance_id: string;
  reviewedChanges: RosterSyncReviewedChange[];
  authzData: AuthzDataWithEffectiveUser;
  requiredRole: 'Student Data Editor'[];
}): Promise<AppliedRosterSync> {
  assertHasRole(authzData, requiredRole);

  const closed = new RosterSyncError(
    'review_closed',
    'This review is closed, so its changes can no longer be applied. Fetch the roster again.',
  );
  const apply = async (): Promise<AppliedRosterSync | RosterSyncError> => {
    const operation = await selectAndLockOptionalManualLti13RosterSyncOperation({
      id: operation_id,
      course_instance_id,
    });
    if (operation?.status !== 'pending') return closed;

    const instance = (await selectLti13Links(course_instance_id)).find(
      (link) => link.lti13_course_instance.id === operation.lti13_course_instance_id,
    );
    if (!instance) return closed;
    const ineligibility = getRosterSyncIneligibility(instance);
    if (ineligibility) return ineligibility;

    // Errors are returned rather than thrown so that these updates are committed.
    if (isRosterSyncReviewExpired(operation)) {
      await closePendingLti13RosterSyncOperation({ id: operation.id, status: 'invalidated' });
      return new RosterSyncError(
        'review_expired',
        'This roster is too old to apply. Fetch it again to review the latest changes.',
      );
    }
    const snapshot = RosterSyncSnapshotSchema.safeParse(operation);
    if (!snapshot.success) {
      await closePendingLti13RosterSyncOperation({ id: operation.id, status: 'invalidated' });
      return closed;
    }

    const changes = new Map(
      (
        await selectRosterSyncChanges({ course_instance_id, instance, snapshot: snapshot.data })
      ).map((change) => [change.key, change]),
    );
    const approvedChanges = new Map<string, RosterSyncChange>();
    const staleKeys = new Set<string>();
    for (const reviewed of reviewedChanges) {
      if (!reviewed.approved) continue;
      const key = getRosterSyncChangeKey({
        sub: reviewed.sub,
        enrollmentId: reviewed.enrollment?.id ?? null,
      });
      const change = changes.get(key);
      if (change && matchesReview(change, reviewed)) {
        approvedChanges.set(key, change);
      } else {
        staleKeys.add(key);
      }
    }

    const counts = await applyChanges({
      changes: [...approvedChanges.values()],
      operationId: operation.id,
      course_instance_id,
      lti13_course_instance_id: operation.lti13_course_instance_id,
      authzData,
    });
    await markLti13RosterSyncOperationApplied({
      operation,
      review_decisions: { schema_version: 1, changes: reviewedChanges },
    });
    return { ...counts, staleKeys: [...staleKeys] };
  };

  let result: AppliedRosterSync | RosterSyncError;
  try {
    result = await runWithExclusiveEnrollmentBarrier(course_instance_id, apply);
  } catch (err) {
    await closePendingLti13RosterSyncOperation({ id: operation_id, status: 'failed' });
    throw err;
  }
  if (result instanceof RosterSyncError) throw result;
  return result;
}
