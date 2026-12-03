-- BLOCK select_instance_question_ids
SELECT
  iq.id
FROM
  instance_questions AS iq
WHERE
  iq.assessment_instance_id = $assessment_instance_id
ORDER BY
  iq.id;

-- BLOCK select_instance_question_points
SELECT
  iq.points
FROM
  instance_questions AS iq
WHERE
  iq.id = $instance_question_id;

-- BLOCK insert_preview_variant
INSERT INTO
  variants (
    question_id,
    course_id,
    authn_user_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options
  )
SELECT
  q.id,
  q.course_id,
  $user_id AS authn_user_id,
  $user_id,
  'seed',
  '{}',
  '{}',
  '{}'
FROM
  questions AS q
WHERE
  q.course_id = 1
  AND q.qid = 'addNumbers'
RETURNING
  id;

-- BLOCK select_issue
SELECT
  i.variant_id,
  i.student_message,
  i.manually_reported,
  i.user_id
FROM
  issues AS i
WHERE
  i.id = $issue_id;

-- BLOCK select_enrollment_status
SELECT
  e.status
FROM
  enrollments AS e
  LEFT JOIN users AS u ON (u.id = e.user_id)
WHERE
  e.course_instance_id = 1
  AND (
    u.uid = $uid
    OR e.pending_uid = $uid
  );

-- BLOCK insert_other_course
INSERT INTO
  courses (display_timezone, path)
VALUES
  ('UTC', '/other-course')
RETURNING
  id;

-- BLOCK insert_issue
INSERT INTO
  issues (course_id, course_caused, open, student_message)
VALUES
  ($course_id, TRUE, $open, 'Broken')
RETURNING
  id;

-- BLOCK select_issue_open
SELECT
  i.open
FROM
  issues AS i
WHERE
  i.id = $issue_id;

-- BLOCK select_issue_audit_logs
SELECT
  al.old_state,
  al.new_state
FROM
  audit_logs AS al
WHERE
  al.table_name = 'issues'
  AND al.row_id = $issue_id
  AND al.authn_user_id = $user_id
ORDER BY
  al.id;

-- BLOCK select_enrollment_id
SELECT
  e.id
FROM
  enrollments AS e
WHERE
  e.course_instance_id = 1
  AND e.user_id = $user_id;

-- BLOCK select_extensions
SELECT
  pe.id,
  pe.name,
  pe.end_date,
  array_agg(
    pee.enrollment_id
    ORDER BY
      pee.enrollment_id
  ) FILTER (
    WHERE
      pee.enrollment_id IS NOT NULL
  ) AS enrollment_ids
FROM
  course_instance_publishing_extensions AS pe
  LEFT JOIN course_instance_publishing_extension_enrollments AS pee ON (
    pee.course_instance_publishing_extension_id = pe.id
  )
WHERE
  pe.course_instance_id = $course_instance_id
GROUP BY
  pe.id
ORDER BY
  pe.id;

-- BLOCK select_attempt
SELECT
  ai.open,
  ai.date_limit,
  ai.score_perc,
  (
    SELECT
      count(*)::integer
    FROM
      assessment_state_logs AS asl
    WHERE
      asl.assessment_instance_id = ai.id
      AND asl.auth_user_id = $user_id
  ) AS state_logs,
  (
    SELECT
      count(*)::integer
    FROM
      assessment_score_logs AS asl
    WHERE
      asl.assessment_instance_id = ai.id
      AND asl.auth_user_id = $user_id
  ) AS score_logs
FROM
  assessment_instances AS ai
WHERE
  ai.id = $assessment_instance_id;

-- BLOCK close_attempt
UPDATE assessment_instances
SET
  open = FALSE
WHERE
  id = $assessment_instance_id;

-- BLOCK select_label_members
SELECT
  sle.enrollment_id
FROM
  student_label_enrollments AS sle
  JOIN student_labels AS sl ON (sl.id = sle.student_label_id)
WHERE
  sl.course_instance_id = 1
  AND sl.name = $label_name
ORDER BY
  sle.enrollment_id;

-- BLOCK count_label_audit_events
SELECT
  count(*)::integer
FROM
  audit_events AS ae
WHERE
  ae.table_name = 'student_label_enrollments'
  AND ae.action_detail = $action_detail
  AND ae.agent_authn_user_id = $user_id;

-- BLOCK select_course_instance_id
SELECT
  ci.id
FROM
  course_instances AS ci
WHERE
  ci.course_id = 1
  AND ci.short_name = $short_name;
