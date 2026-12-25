-- BLOCK insert_lti13_instance
INSERT INTO
  lti13_instances (institution_id, name, roster_sync_allowed)
VALUES
  ($institution_id, 'Test LMS', TRUE)
RETURNING
  *;

-- BLOCK insert_lti13_course_instance
INSERT INTO
  lti13_course_instances (
    course_instance_id,
    lti13_instance_id,
    deployment_id,
    context_id
  )
VALUES
  (
    $course_instance_id,
    $lti13_instance_id,
    'deployment',
    'context'
  )
RETURNING
  *;

-- BLOCK delete_enrollments
DELETE FROM enrollments
WHERE
  course_instance_id = $course_instance_id;

-- BLOCK update_uid_regexp
UPDATE institutions
SET
  uid_regexp = '@example\.com$'
WHERE
  id = $institution_id;
