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
