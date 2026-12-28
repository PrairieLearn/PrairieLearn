-- BLOCK configure_lms_courses
UPDATE lti13_course_instances
SET
  context_memberships_url = $memberships_url,
  lineitems_url = $lineitems_url || '/' || context_id,
  resource_link_id = context_id
WHERE
  lti13_instance_id = '1';

-- BLOCK select_lti13_course_instance
SELECT
  *
FROM
  lti13_course_instances
WHERE
  id = $id;

-- BLOCK clear_enrollment_created_at
UPDATE enrollments
SET
  created_at = NULL
WHERE
  id = $id
RETURNING
  *;

-- BLOCK insert_linked_assessment
INSERT INTO
  lti13_assessments (
    assessment_id,
    lti13_course_instance_id,
    lineitem,
    lineitem_id_url
  )
SELECT
  id,
  $lti13_course_instance_id,
  '{}',
  'https://example.com/delete-link-lineitem'
FROM
  assessments
WHERE
  course_instance_id = 1
  AND deleted_at IS NULL
ORDER BY
  id
LIMIT
  1;

-- BLOCK delete_enrollment
DELETE FROM enrollments
WHERE
  id = $id;
