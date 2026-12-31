-- BLOCK select_assessment_short_names
SELECT
  a.short_name
FROM
  assessments AS a
WHERE
  a.course_instance_id = $course_instance_id
  AND a.deleted_at IS NULL;
