-- BLOCK set_assessment_instance_date
UPDATE assessment_instances
SET
  date = $date
WHERE
  id = $assessment_instance_id;

-- BLOCK select_instance_question
SELECT
  iq.id
FROM
  instance_questions iq
  JOIN assessment_questions aq ON aq.id = iq.assessment_question_id
  JOIN questions q ON q.id = aq.question_id
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND q.qid = $qid;

-- BLOCK select_latest_submission
SELECT
  s.*
FROM
  submissions s
  JOIN variants v ON v.id = s.variant_id
WHERE
  v.instance_question_id = $instance_question_id
ORDER BY
  s.id DESC
LIMIT
  1;

-- BLOCK select_workspace_id
SELECT
  workspace_id
FROM
  variants
WHERE
  instance_question_id = $instance_question_id
ORDER BY
  id DESC
LIMIT
  1;

-- BLOCK mark_workspace_running
UPDATE workspaces
SET
  state = 'running'
WHERE
  id = $workspace_id;

-- BLOCK fail_workspace_snapshot
UPDATE workspace_exam_grace_snapshots
SET
  captured_at = NULL,
  capture_error = 'The workspace capture missed the exam deadline.'
WHERE
  workspace_id = $workspace_id
  AND deadline = $deadline;

-- BLOCK count_submissions
SELECT
  COUNT(*)::integer
FROM
  submissions s
  JOIN variants v ON v.id = s.variant_id
WHERE
  v.instance_question_id = $instance_question_id;
