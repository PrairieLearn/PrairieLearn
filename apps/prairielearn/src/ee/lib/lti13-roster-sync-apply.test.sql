-- BLOCK insert_lti13_instance
INSERT INTO
  lti13_instances (
    institution_id,
    name,
    roster_sync_allowed,
    uin_attribute
  )
VALUES
  ($institution_id, 'Test LMS', TRUE, '["uin"]')
RETURNING
  *;

-- BLOCK insert_lti13_course_instance
INSERT INTO
  lti13_course_instances (
    course_instance_id,
    lti13_instance_id,
    deployment_id,
    context_id,
    context_memberships_url,
    resource_link_id
  )
VALUES
  (
    $course_instance_id,
    $lti13_instance_id,
    'deployment',
    'context',
    'https://lms.example.com/memberships',
    'resource-link'
  )
RETURNING
  *;

-- BLOCK reset
WITH
  deleted_operations AS (
    DELETE FROM lti13_roster_sync_operations
  )
DELETE FROM enrollments
WHERE
  course_instance_id = $course_instance_id;

-- BLOCK select_enrollments
SELECT
  *
FROM
  enrollments
WHERE
  course_instance_id = $course_instance_id
ORDER BY
  id;

-- BLOCK select_operation
SELECT
  *
FROM
  lti13_roster_sync_operations
WHERE
  id = $id;

-- BLOCK select_roster_last_synced_at
SELECT
  roster_last_synced_at
FROM
  lti13_course_instances
WHERE
  id = $id;

-- BLOCK age_operation
UPDATE lti13_roster_sync_operations
SET
  created_at = now() - interval '25 hours'
WHERE
  id = $id;

-- BLOCK select_audit_events
SELECT
  *
FROM
  audit_events
WHERE
  table_name = 'enrollments'
  AND context ->> 'lti13_roster_sync_operation_id' = $operation_id
ORDER BY
  id;

-- BLOCK insert_label_enrollment
WITH
  label AS (
    INSERT INTO
      student_labels (course_instance_id, name, color, uuid)
    VALUES
      (
        $course_instance_id,
        'Roster sync label',
        'blue1',
        gen_random_uuid()
      )
    RETURNING
      id
  )
INSERT INTO
  student_label_enrollments (enrollment_id, student_label_id)
SELECT
  $enrollment_id,
  label.id
FROM
  label;

-- BLOCK select_labeled_enrollment_ids
SELECT
  enrollment_id
FROM
  student_label_enrollments;
