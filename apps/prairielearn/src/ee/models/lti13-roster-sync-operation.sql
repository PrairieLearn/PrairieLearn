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
  JOIN lti13_instances AS li ON (li.id = lci.lti13_instance_id)
WHERE
  lci.id = $lti13_course_instance_id
  AND lci.course_instance_id = $course_instance_id
  AND li.roster_sync_allowed
  -- Syncing can be disallowed and allowed again while the roster is being fetched. The UINs
  -- in the roster are wrong if this was corrected in between.
  AND li.uin_attribute = $uin_attribute
  -- Wait for a concurrent removal of the link to finish, so that this inserts nothing
  -- instead of violating the foreign key. Also wait for roster syncing to finish being
  -- disallowed, so that this can't insert an operation that was too late to be invalidated.
FOR SHARE OF
  lci,
  li
RETURNING
  id;

-- BLOCK invalidate_pending_lti13_roster_sync_operations_for_instance
UPDATE lti13_roster_sync_operations AS o
SET
  status = 'invalidated'
FROM
  lti13_course_instances AS lci
WHERE
  lci.id = o.lti13_course_instance_id
  AND lci.lti13_instance_id = $lti13_instance_id
  AND o.status = 'pending';

-- BLOCK select_lti13_roster_sync_operation
SELECT
  *
FROM
  lti13_roster_sync_operations
WHERE
  id = $id
  AND course_instance_id = $course_instance_id;
