-- BLOCK select_instance_questions_for_assessment_instance
SELECT
  iq.*,
  q.qid
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  iq.assessment_instance_id = $assessment_instance_id
ORDER BY
  aq.number ASC;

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
    score,
    credit
  )
VALUES
  ($variant_id, $user_id, '{}'::jsonb, $score, 100)
RETURNING
  id;

-- BLOCK set_instance_question_initial_auto_points
UPDATE instance_questions
SET
  auto_points = $auto_points,
  points = $auto_points,
  requires_manual_grading = TRUE
WHERE
  id = $instance_question_id;

-- BLOCK select_instance_question_by_id
SELECT
  *
FROM
  instance_questions
WHERE
  id = $id;

-- BLOCK select_submission_by_id
SELECT
  *
FROM
  submissions
WHERE
  id = $id;
