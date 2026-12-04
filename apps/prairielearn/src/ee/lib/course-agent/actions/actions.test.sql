-- BLOCK select_instance_question_id
SELECT
  iq.id
FROM
  instance_questions AS iq
WHERE
  iq.assessment_instance_id = $assessment_instance_id
ORDER BY
  iq.id
LIMIT
  1;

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

-- BLOCK insert_student_variant
INSERT INTO
  variants (
    question_id,
    course_id,
    course_instance_id,
    instance_question_id,
    number,
    authn_user_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options
  )
SELECT
  aq.question_id,
  1,
  1,
  iq.id,
  1,
  $user_id AS authn_user_id,
  $user_id,
  'seed',
  '{}',
  '{}',
  '{}'
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
WHERE
  iq.id = $instance_question_id
RETURNING
  id;

-- BLOCK select_issues
SELECT
  i.student_message,
  i.manually_reported,
  i.user_id
FROM
  issues AS i
WHERE
  i.variant_id = $variant_id;
