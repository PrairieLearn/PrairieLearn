-- BLOCK select_instance_question
SELECT
  iq.id
FROM
  instance_questions iq
  JOIN assessment_questions aq ON aq.id = iq.assessment_question_id
  JOIN questions q ON q.id = aq.question_id
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND q.qid = 'workspace'
  AND q.deleted_at IS NULL;

-- BLOCK stop_workspace
UPDATE workspaces
SET
  state = 'stopped'
WHERE
  id = $workspace_id
RETURNING
  *;

-- BLOCK set_assessment_deadline
UPDATE assessment_instances
SET
  date_limit = $deadline
WHERE
  id = $assessment_instance_id;

-- BLOCK set_assessment_deadline_with_microseconds
UPDATE assessment_instances
SET
  date_limit = $deadline::timestamptz + interval '456 microseconds'
WHERE
  id = $assessment_instance_id;

-- BLOCK mark_snapshot_captured
UPDATE workspace_exam_grace_snapshots
SET
  captured_at = clock_timestamp()
WHERE
  workspace_id = $workspace_id
  AND deadline = $deadline;
