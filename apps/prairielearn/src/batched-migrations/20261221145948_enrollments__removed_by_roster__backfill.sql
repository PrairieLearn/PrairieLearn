-- Servers running code from before the column existed change `status` without
-- clearing the flag, so it can be left set on enrollments that came back.
-- BLOCK clear_removed_by_roster
UPDATE enrollments
SET
  removed_by_roster = FALSE
WHERE
  id >= $start
  AND id <= $end
  AND status <> 'removed'
  AND removed_by_roster;

-- Lock these before reading their audit events, so that a concurrent change can't
-- finish in between and have its flag overwritten. Enrollments that become `removed`
-- after this already have the right flag.
-- BLOCK select_and_lock_removed_enrollments
SELECT
  id
FROM
  enrollments
WHERE
  id >= $start
  AND id <= $end
  AND status = 'removed'
ORDER BY
  id
FOR NO KEY UPDATE;

-- The audit event for the most recent removal records whether a sync or an
-- instructor caused it. The flag can be wrong in either direction:
--
-- - Student list sync was the only way to become `removed` before #16592, so
--   existing rows cannot rely on the column's default of FALSE.
-- - During the deploy that added the column, older servers could leave the flag
--   set from an earlier sync removal when an instructor removed the student.
-- BLOCK backfill_removed_by_roster
UPDATE enrollments AS e
SET
  removed_by_roster = NOT e.removed_by_roster
WHERE
  e.id = ANY ($enrollment_ids::bigint[])
  AND e.removed_by_roster <> COALESCE(
    (
      SELECT
        ae.action_detail
      FROM
        audit_events AS ae
      WHERE
        ae.enrollment_id = e.id
        AND ae.table_name = 'enrollments'
        AND ae.row_id = e.id
        AND ae.action = 'update'
        AND ae.new_row ->> 'status' = 'removed'
        AND ae.old_row ->> 'status' <> 'removed'
      ORDER BY
        ae.id DESC
      LIMIT
        1
    ) = 'removed_by_manual_sync',
    FALSE
  );
