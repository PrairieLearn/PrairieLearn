-- BLOCK insert_manual_lti13_roster_sync_operation
INSERT INTO
  lti13_roster_sync_operations (
    course_instance_id,
    lti13_course_instance_id,
    created_by,
    status,
    roster,
    roster_data
  )
SELECT
  lci.course_instance_id,
  lci.id,
  $created_by,
  'pending',
  $roster,
  $roster_data
FROM
  lti13_course_instances AS lci
WHERE
  lci.id = $lti13_course_instance_id
  AND lci.course_instance_id = $course_instance_id
  -- Wait for a concurrent removal of the link to finish, so that this inserts nothing
  -- instead of violating the foreign key.
FOR KEY SHARE OF
  lci
RETURNING
  id;

-- BLOCK select_lti13_roster_sync_operation
SELECT
  *
FROM
  lti13_roster_sync_operations
WHERE
  id = $id
  AND course_instance_id = $course_instance_id;

-- BLOCK invalidate_pending_automatic_lti13_roster_sync_operations
UPDATE lti13_roster_sync_operations
SET
  status = 'invalidated'
WHERE
  course_instance_id = $course_instance_id
  AND created_by IS NULL
  AND status = 'pending';
