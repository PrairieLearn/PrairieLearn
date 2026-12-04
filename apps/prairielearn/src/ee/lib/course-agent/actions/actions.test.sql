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

-- BLOCK select_issues
SELECT
  i.student_message,
  i.manually_reported,
  i.user_id
FROM
  issues AS i
WHERE
  i.variant_id = $variant_id;
