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

-- BLOCK delete_enrollment
DELETE FROM enrollments
WHERE
  id = $id;
