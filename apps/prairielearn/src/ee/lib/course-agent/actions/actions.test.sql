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

-- BLOCK insert_student_variant
WITH
  target_aq AS (
    SELECT
      aq.id AS assessment_question_id,
      aq.assessment_id,
      aq.question_id,
      a.course_instance_id
    FROM
      assessment_questions AS aq
      JOIN assessments AS a ON (a.id = aq.assessment_id)
      JOIN questions AS q ON (q.id = aq.question_id)
    WHERE
      a.course_instance_id = 1
      AND q.qid = 'addNumbers'
    LIMIT
      1
  ),
  new_ai AS (
    INSERT INTO
      assessment_instances (assessment_id, user_id, auth_user_id, number)
    SELECT
      assessment_id,
      $user_id,
      $user_id AS auth_user_id,
      1
    FROM
      target_aq
    RETURNING
      id
  ),
  new_iq AS (
    INSERT INTO
      instance_questions (
        assessment_instance_id,
        assessment_question_id,
        authn_user_id
      )
    SELECT
      new_ai.id,
      target_aq.assessment_question_id,
      $user_id
    FROM
      new_ai,
      target_aq
    RETURNING
      id
  )
INSERT INTO
  variants (
    question_id,
    course_id,
    course_instance_id,
    instance_question_id,
    authn_user_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options
  )
SELECT
  target_aq.question_id,
  1,
  target_aq.course_instance_id,
  new_iq.id,
  $user_id AS authn_user_id,
  $user_id,
  'seed',
  '{}',
  '{}',
  '{}'
FROM
  target_aq,
  new_iq
RETURNING
  id;

-- BLOCK set_question_deleted_at
UPDATE questions
SET
  deleted_at = $deleted_at
WHERE
  course_id = 1
  AND qid = 'addNumbers';
