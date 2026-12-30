-- BLOCK update_roster
UPDATE lti13_roster_sync_operations
SET
  roster = $roster
WHERE
  id = $id;

-- BLOCK delete_lti13_course_instance
DELETE FROM lti13_course_instances
WHERE
  id = $id;

-- BLOCK is_blocking_another_query
SELECT
  EXISTS (
    SELECT
      1
    FROM
      pg_stat_activity
    WHERE
      pg_backend_pid() = ANY (pg_blocking_pids(pid))
  );
