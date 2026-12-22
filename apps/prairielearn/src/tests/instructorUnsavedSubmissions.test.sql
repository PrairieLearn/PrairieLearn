-- BLOCK select_instance_question
SELECT
  iq.id
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND q.qid = $qid;

-- BLOCK select_variant
SELECT
  *
FROM
  variants
WHERE
  id = $variant_id;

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

-- BLOCK set_recovery_timeline
WITH
  started AS (
    UPDATE assessment_instances
    SET
      date = $start
    WHERE
      id = $assessment_instance_id
  ),
  captured AS (
    UPDATE unsaved_submissions
    SET
      updated_at = $start::timestamptz + interval '10 minutes'
    WHERE
      variant_id = $variant_id
  )
UPDATE submissions
SET
  date = $start::timestamptz + interval '20 minutes'
WHERE
  variant_id = $variant_id;

-- BLOCK set_open
WITH
  updated_variant AS (
    UPDATE variants
    SET
      open = $open
    WHERE
      id = $variant_id
    RETURNING
      instance_question_id
  ),
  updated_question AS (
    UPDATE instance_questions AS iq
    SET
      open = $open
    FROM
      updated_variant AS v
    WHERE
      iq.id = v.instance_question_id
    RETURNING
      iq.assessment_instance_id
  )
UPDATE assessment_instances AS ai
SET
  open = $open
FROM
  updated_question AS iq
WHERE
  ai.id = iq.assessment_instance_id;

-- BLOCK select_open
SELECT
  ai.open AS assessment_open,
  iq.open AS question_open,
  v.open AS variant_open
FROM
  variants AS v
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
WHERE
  v.id = $variant_id;

-- BLOCK select_question_auto_points
SELECT
  auto_points
FROM
  instance_questions
WHERE
  id = $instance_question_id;

-- BLOCK set_attempts_exhausted
UPDATE instance_questions
SET
  open = FALSE,
  points_list = '{}',
  number_attempts = cardinality(points_list_original),
  auto_points = 4,
  points = 4
WHERE
  id = $instance_question_id;
