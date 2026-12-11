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

-- BLOCK count_submissions
SELECT
  count(*)::integer
FROM
  submissions
WHERE
  variant_id = $variant_id;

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
    exam_uuid,
    uids
  )
VALUES
  (
    $assessment_id,
    $number,
    'Exam',
    100,
    TRUE,
    $exam_uuid,
    $uids
  );

-- BLOCK restore_modern_pt_rule
WITH
  deleted_rule AS (
    DELETE FROM assessment_access_rules
    WHERE
      assessment_id = $assessment_id
      AND number >= 10001
  )
UPDATE assessments
SET
  modern_access_control = TRUE
WHERE
  id = $assessment_id;

-- BLOCK add_modern_pt_exam
INSERT INTO
  assessment_access_control_prairietest_exams (
    assessment_access_control_rule_id,
    uuid,
    read_only
  )
SELECT
  id,
  $exam_uuid,
  FALSE
FROM
  assessment_access_control_rules
WHERE
  assessment_id = $assessment_id
  AND target_type = 'none';

-- BLOCK delete_modern_pt_exam
DELETE FROM assessment_access_control_prairietest_exams
WHERE
  uuid = $exam_uuid;

-- BLOCK add_pt_reservation
WITH
  created_exam AS (
    INSERT INTO
      pt_exams (uuid)
    VALUES
      ($exam_uuid)
    RETURNING
      *
  ),
  created_session AS (
    INSERT INTO
      pt_sessions (date, lockdown_browser_enabled)
    VALUES
      ($access_start, FALSE)
    RETURNING
      *
  ),
  created_enrollment AS (
    INSERT INTO
      pt_enrollments (user_id)
    VALUES
      ($user_id)
    RETURNING
      *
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
  e.id AS enrollment_id,
  x.id AS exam_id,
  s.id AS session_id
FROM
  created_enrollment AS e,
  created_exam AS x,
  created_session AS s;
