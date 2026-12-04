-- BLOCK select_instance_question
SELECT
  iq.id
FROM
  instance_questions iq
  JOIN assessment_questions aq ON aq.id = iq.assessment_question_id
  JOIN questions q ON q.id = aq.question_id
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND q.qid = 'addNumbers';

-- BLOCK make_exam_idle
UPDATE assessment_instances
SET
  auto_close = TRUE,
  date = $date,
  date_limit = $date_limit,
  modified_at = $modified_at
WHERE
  id = $assessment_instance_id;

-- BLOCK lock_assessment_instance
SELECT
  pg_backend_pid()
FROM
  assessment_instances
WHERE
  id = $assessment_instance_id
FOR NO KEY UPDATE;

-- BLOCK cron_waiting_on_admission
SELECT
  EXISTS (
    SELECT
      1
    FROM
      pg_stat_activity
    WHERE
      $backend_pid = ANY (pg_blocking_pids(pid))
  );

-- BLOCK expire_admission
UPDATE assessment_instance_grace_saves
SET
  expires_at = CURRENT_TIMESTAMP - INTERVAL '1 second'
WHERE
  id = $admission_id;
