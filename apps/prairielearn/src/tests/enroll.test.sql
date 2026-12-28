-- BLOCK update_modern_publishing
UPDATE course_instances
SET
  modern_publishing = $modern_publishing
WHERE
  id = $course_instance_id;
