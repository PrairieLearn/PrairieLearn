import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

import {
  type Lti13RosterSyncOperation,
  Lti13RosterSyncOperationSchema,
} from '../../lib/db-types.js';
import {
  type RosterSyncSnapshot,
  RosterSyncSnapshotSchema,
} from '../lib/lti13-roster-sync-snapshot.js';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Inserts a pending operation for an instructor to review. Throws an error if the snapshot is
 * invalid. Returns null if the course instance has no such LTI link, or if its LTI instance doesn't
 * allow roster syncing or has a different UIN attribute. These can all change while the roster is
 * being fetched.
 */
export async function insertManualLti13RosterSyncOperation({
  course_instance_id,
  lti13_course_instance_id,
  uin_attribute,
  created_by,
  snapshot,
}: {
  course_instance_id: string;
  lti13_course_instance_id: string;
  /** The LTI instance's UIN attribute when it was used to read the UINs in the roster. */
  uin_attribute: string;
  created_by: string;
  snapshot: RosterSyncSnapshot;
}): Promise<Pick<Lti13RosterSyncOperation, 'id'> | null> {
  const { roster, roster_data } = RosterSyncSnapshotSchema.parse(snapshot);
  return await queryOptionalRow(
    sql.insert_manual_lti13_roster_sync_operation,
    {
      course_instance_id,
      lti13_course_instance_id,
      uin_attribute,
      created_by,
      roster: JSON.stringify(roster),
      roster_data: JSON.stringify(roster_data),
    },
    Lti13RosterSyncOperationSchema.pick({ id: true }),
  );
}

/**
 * Invalidates every operation of an LTI instance that hasn't been applied yet. Call this in the
 * transaction that disallows roster syncing: the instance's UIN settings can change after that,
 * so a roster fetched earlier could match the wrong students.
 */
export async function invalidatePendingLti13RosterSyncOperationsForInstance(
  lti13_instance_id: string,
): Promise<void> {
  await execute(sql.invalidate_pending_lti13_roster_sync_operations_for_instance, {
    lti13_instance_id,
  });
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
