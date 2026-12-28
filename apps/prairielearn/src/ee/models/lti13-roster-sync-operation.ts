import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

import {
  type Lti13RosterSyncOperation,
  Lti13RosterSyncOperationSchema,
} from '../../lib/db-types.js';
import {
  type RosterSyncReviewDecisions,
  type RosterSyncSnapshot,
  RosterSyncSnapshotSchema,
} from '../lib/lti13-roster-sync-snapshot.js';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Inserts a pending operation for an instructor to review. Throws an error if the snapshot is
 * invalid. Returns null if the course instance has no such LTI link, which happens if someone
 * removes the link while the roster is being fetched.
 */
export async function insertManualLti13RosterSyncOperation({
  course_instance_id,
  lti13_course_instance_id,
  created_by,
  snapshot,
}: {
  course_instance_id: string;
  lti13_course_instance_id: string;
  created_by: string;
  snapshot: RosterSyncSnapshot;
}): Promise<Pick<Lti13RosterSyncOperation, 'id'> | null> {
  const { roster, roster_data } = RosterSyncSnapshotSchema.parse(snapshot);
  return await queryOptionalRow(
    sql.insert_manual_lti13_roster_sync_operation,
    {
      course_instance_id,
      lti13_course_instance_id,
      created_by,
      roster: JSON.stringify(roster),
      roster_data: JSON.stringify(roster_data),
    },
    Lti13RosterSyncOperationSchema.pick({ id: true }),
  );
}

/** Use `RosterSyncSnapshotSchema` to read the roster documents of the returned operation. */
export async function selectOptionalLti13RosterSyncOperation({
  id,
  course_instance_id,
}: {
  id: string;
  course_instance_id: string;
}): Promise<Lti13RosterSyncOperation | null> {
  return await queryOptionalRow(
    sql.select_lti13_roster_sync_operation,
    { id, course_instance_id },
    Lti13RosterSyncOperationSchema,
  );
}

/**
 * Invalidates automatic operations that haven't been applied yet, including any whose roster is
 * still being fetched, from every LTI link of the course instance.
 */
export async function invalidatePendingAutomaticLti13RosterSyncOperations(
  course_instance_id: string,
): Promise<void> {
  await execute(sql.invalidate_pending_automatic_lti13_roster_sync_operations, {
    course_instance_id,
  });
}

/** Locks a manual operation. Returns null if it or its course instance has been deleted. */
export async function selectAndLockOptionalManualLti13RosterSyncOperation({
  id,
  course_instance_id,
}: {
  id: string;
  course_instance_id: string;
}): Promise<Lti13RosterSyncOperation | null> {
  return await queryOptionalRow(
    sql.select_and_lock_manual_lti13_roster_sync_operation,
    { id, course_instance_id },
    Lti13RosterSyncOperationSchema,
  );
}

/** Ends a pending operation without applying it. Does nothing if it's no longer pending. */
export async function closePendingLti13RosterSyncOperation({
  id,
  status,
}: {
  id: string;
  status: 'invalidated' | 'failed';
}): Promise<void> {
  await execute(sql.close_pending_lti13_roster_sync_operation, { id, status });
}

/**
 * Records that an operation was applied, and invalidates the course instance's other pending
 * operations. Must be called in the same transaction as the enrollment changes.
 */
export async function markLti13RosterSyncOperationApplied({
  operation,
  review_decisions,
}: {
  operation: Lti13RosterSyncOperation;
  review_decisions: RosterSyncReviewDecisions;
}): Promise<void> {
  await execute(sql.mark_lti13_roster_sync_operation_applied, {
    id: operation.id,
    review_decisions: JSON.stringify(review_decisions),
  });
  await execute(sql.update_roster_last_synced_at, {
    lti13_course_instance_id: operation.lti13_course_instance_id,
  });
  await execute(sql.invalidate_pending_lti13_roster_sync_operations, {
    course_instance_id: operation.course_instance_id,
  });
}
