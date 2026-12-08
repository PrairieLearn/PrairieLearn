-- BLOCK make_exam_idle
UPDATE assessment_instances
SET
  auto_close = TRUE,
  date = $date,
  date_limit = $date_limit,
  modified_at = $modified_at
WHERE
  id = $assessment_instance_id;
