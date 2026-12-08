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

-- BLOCK stop_workspace_for_variant
UPDATE workspaces AS w
SET
  state = 'stopped'
FROM
  variants AS v
WHERE
  v.id = $variant_id
  AND w.id = v.workspace_id
RETURNING
  to_jsonb(v.*) AS variant,
  w.version;

-- BLOCK select_latest_submission
SELECT
  *
FROM
  submissions
WHERE
  variant_id = $variant_id
ORDER BY
  id DESC
LIMIT
  1;

-- BLOCK set_pt_reservation_end
UPDATE pt_reservations r
SET
  access_end = $access_end
FROM
  pt_enrollments pe
WHERE
  pe.id = r.enrollment_id
  AND pe.user_id = $user_id;

-- BLOCK set_assessment_instance_dates
UPDATE assessment_instances
SET
  date = $date,
  date_limit = $date_limit
WHERE
  id = $assessment_instance_id;

-- BLOCK set_assessment_password
UPDATE assessment_access_control_rules
SET
  date_control_password = $password,
  date_control_password_overridden = $password::text IS NOT NULL
WHERE
  assessment_id = (
    SELECT
      assessment_id
    FROM
      assessment_instances
    WHERE
      id = $assessment_instance_id
  )
  AND number = 0;

-- BLOCK link_pt_exam_to_enrollment_override
WITH
  new_rule AS (
    INSERT INTO
      assessment_access_control_rules (assessment_id, number, target_type, uuid)
    VALUES
      (
        $assessment_id,
        1,
        'enrollment',
        gen_random_uuid()
      )
    RETURNING
      id
  ),
  rule_target AS (
    INSERT INTO
      assessment_access_control_enrollments (assessment_access_control_rule_id, enrollment_id)
    SELECT
      new_rule.id AS assessment_access_control_rule_id,
      e.id AS enrollment_id
    FROM
      new_rule,
      enrollments e
    WHERE
      e.user_id = $user_id
      AND e.course_instance_id = $course_instance_id
  )
INSERT INTO
  assessment_access_control_prairietest_exams (assessment_access_control_rule_id, uuid)
SELECT
  id,
  $exam_uuid
FROM
  new_rule;

-- BLOCK enable_legacy_pt_rule
WITH
  updated_assessment AS (
    UPDATE assessments
    SET
      modern_access_control = FALSE
    WHERE
      id = $assessment_id
  )
INSERT INTO
  assessment_access_rules (
    assessment_id,
    number,
    mode,
    credit,
    active,
    exam_uuid
  )
VALUES
  (
    $assessment_id,
    10001,
    'Exam',
    100,
    TRUE,
    $exam_uuid
  );

-- BLOCK set_legacy_pt_password
UPDATE assessment_access_rules
SET
  password = $password
WHERE
  assessment_id = $assessment_id
  AND number = 10001;

-- BLOCK restore_modern_pt_rule
WITH
  deleted_rule AS (
    DELETE FROM assessment_access_rules
    WHERE
      assessment_id = $assessment_id
      AND number = 10001
  )
UPDATE assessments
SET
  modern_access_control = TRUE
WHERE
  id = $assessment_id;

-- BLOCK lock_assessment_instance
SELECT
  id
FROM
  assessment_instances
WHERE
  id = $assessment_instance_id
FOR NO KEY UPDATE;

-- BLOCK is_blocking_other_transaction
-- The holding transaction's pg_stat_activity snapshot can predate the waiting connection.
SELECT
  EXISTS (
    SELECT
      1
    FROM
      pg_locks
    WHERE
      NOT granted
      AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
  );
