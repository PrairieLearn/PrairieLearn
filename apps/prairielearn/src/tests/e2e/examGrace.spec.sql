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

-- BLOCK count_submissions
SELECT
  COUNT(*)::integer
FROM
  submissions s
  JOIN variants v ON v.id = s.variant_id
WHERE
  v.instance_question_id = $instance_question_id;

-- BLOCK add_makeup_reservation
WITH
  makeup_session AS (
    INSERT INTO
      pt_sessions (date)
    VALUES
      ($access_start)
    RETURNING
      id
  )
INSERT INTO
  pt_reservations (
    access_start,
    access_end,
    enrollment_id,
    exam_id,
    session_id
  )
SELECT
  $access_start,
  $access_end,
  r.enrollment_id,
  r.exam_id,
  s.id
FROM
  pt_reservations r
  JOIN pt_enrollments e ON e.id = r.enrollment_id
  CROSS JOIN makeup_session s
WHERE
  e.user_id = $user_id;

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
