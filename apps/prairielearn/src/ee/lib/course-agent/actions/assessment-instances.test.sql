-- BLOCK close_assessment_instance
UPDATE assessment_instances
SET
  open = FALSE
WHERE
  id = $assessment_instance_id;
