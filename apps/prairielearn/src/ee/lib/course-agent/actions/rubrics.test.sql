-- BLOCK select_instance_question_for_question
SELECT
  iq.*
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND aq.assessment_id = $assessment_id
  AND aq.question_id = $question_id;

-- BLOCK insert_test_variant
INSERT INTO
  variants (
    instance_question_id,
    question_id,
    course_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options,
    authn_user_id
  )
VALUES
  (
    $instance_question_id,
    $question_id,
    '1',
    $user_id,
    'seed1',
    '{}'::jsonb,
    '{}'::jsonb,
    '{}'::jsonb,
    $user_id
  )
RETURNING
  id;

-- BLOCK insert_test_submission
INSERT INTO
  submissions (
    variant_id,
    auth_user_id,
    submitted_answer,
    credit
  )
VALUES
  ($variant_id, $user_id, '{}'::jsonb, 100)
RETURNING
  id;

-- BLOCK select_instance_question_by_id
SELECT
  *
FROM
  instance_questions
WHERE
  id = $id;
