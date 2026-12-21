-- Student list sync was the only way to become `removed` before #16592, so
-- existing rows cannot rely on the column's default of FALSE. The audit event for
-- the most recent removal records whether a sync or an instructor caused it.
-- BLOCK backfill_removed_by_roster
UPDATE enrollments AS e
SET
  removed_by_roster = TRUE
WHERE
  e.id >= $start
  AND e.id <= $end
  AND e.status = 'removed'
  AND NOT e.removed_by_roster
  AND (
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
  ) = 'removed_by_manual_sync';
