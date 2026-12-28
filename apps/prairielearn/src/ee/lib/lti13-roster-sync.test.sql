-- BLOCK insert_lti13_instance
INSERT INTO
  lti13_instances (
    institution_id,
    name,
    roster_sync_allowed,
    uin_attribute,
    access_tokenset,
    access_token_expires_at
  )
VALUES
  (
    $institution_id,
    'Test LMS',
    TRUE,
    $uin_attribute,
    '{"access_token": "test-token", "token_type": "bearer", "expires_in": 3600, "scope": ""}',
    now() + interval '1 day'
  )
RETURNING
  *;

-- BLOCK insert_lti13_course_instance
INSERT INTO
  lti13_course_instances (
    course_instance_id,
    lti13_instance_id,
    deployment_id,
    context_id,
    resource_link_id
  )
VALUES
  (
    $course_instance_id,
    $lti13_instance_id,
    'deployment',
    $context_id,
    'resource-link'
  )
RETURNING
  *;

-- BLOCK delete_lti13_course_instance
DELETE FROM lti13_course_instances
WHERE
  id = $id;

-- BLOCK insert_operation
INSERT INTO
  lti13_roster_sync_operations (
    course_instance_id,
    lti13_course_instance_id,
    status
  )
VALUES
  (
    $course_instance_id,
    $lti13_course_instance_id,
    $status
  )
RETURNING
  id;

-- BLOCK select_operations
SELECT
  *
FROM
  lti13_roster_sync_operations
ORDER BY
  id;

-- BLOCK delete_operations
DELETE FROM lti13_roster_sync_operations;

-- BLOCK select_other_course_instance_id
SELECT
  id
FROM
  course_instances
WHERE
  id != $course_instance_id
ORDER BY
  id
LIMIT
  1;

-- BLOCK clear_user_uin
UPDATE users
SET
  uin = NULL
WHERE
  id = $user_id;
