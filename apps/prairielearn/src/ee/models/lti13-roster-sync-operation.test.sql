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

-- BLOCK insert_lti13_instance
INSERT INTO
  lti13_instances (
    institution_id,
    name,
    roster_sync_allowed,
    uin_attribute
  )
VALUES
  (1, 'Test LMS', TRUE, $uin_attribute)
RETURNING
  id;

-- BLOCK disallow_roster_sync
UPDATE lti13_instances
SET
  roster_sync_allowed = FALSE
WHERE
  id = $id;

-- BLOCK update_uin_attribute
UPDATE lti13_instances
SET
  uin_attribute = $uin_attribute
WHERE
  id = $id;

-- BLOCK set_operation_applied
UPDATE lti13_roster_sync_operations
SET
  status = 'applied'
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
