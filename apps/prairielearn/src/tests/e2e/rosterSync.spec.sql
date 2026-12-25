-- BLOCK insert_lti13_course_instance
WITH
  inserted_lti13_instance AS (
    INSERT INTO
      lti13_instances (
        institution_id,
        name,
        roster_sync_allowed,
        uin_attribute
      )
    VALUES
      (1, 'Test LMS', TRUE, '["uin"]')
    RETURNING
      id
  )
INSERT INTO
  lti13_course_instances (
    course_instance_id,
    lti13_instance_id,
    deployment_id,
    context_id,
    context_label,
    context_memberships_url,
    resource_link_id
  )
SELECT
  $course_instance_id,
  inserted_lti13_instance.id,
  'deployment',
  'context',
  'DEMO 101',
  'https://lms.example.com/memberships',
  'resource-link'
FROM
  inserted_lti13_instance
RETURNING
  *;
