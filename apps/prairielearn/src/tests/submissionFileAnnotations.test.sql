-- BLOCK insert_variants
WITH
  new_variants AS (
    INSERT INTO
      variants (
        instance_question_id,
        course_id,
        course_instance_id,
        question_id,
        user_id,
        authn_user_id,
        variant_seed
      )
    SELECT
      iq.id AS instance_question_id,
      q.course_id,
      1,
      q.id AS question_id,
      1,
      1,
      'annotation-test'
    FROM
      instance_questions AS iq
      JOIN assessment_questions AS aq ON aq.id = iq.assessment_question_id
      JOIN questions AS q ON q.id = aq.question_id
    WHERE
      iq.assessment_instance_id = $assessment_instance_id
    RETURNING
      id,
      instance_question_id
  )
SELECT
  v.id AS variant_id,
  iq.id AS instance_question_id,
  iq.assessment_question_id
FROM
  new_variants AS v
  JOIN instance_questions AS iq ON iq.id = v.instance_question_id;

-- BLOCK select_grading_state
SELECT
  s.submitted_answer,
  s.feedback,
  s.modified_at AS submission_modified_at,
  iq.modified_at AS instance_question_modified_at,
  iq.manual_points,
  iq.requires_manual_grading,
  (
    SELECT
      COUNT(*)
    FROM
      grading_jobs
    WHERE
      submission_id = s.id
  ) AS grading_jobs
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
WHERE
  s.id = $submission_id;

-- BLOCK insert_submission
INSERT INTO
  submissions (variant_id, submitted_answer, feedback)
VALUES
  (
    $variant_id,
    $submitted_answer::jsonb,
    '{"manual": "Existing feedback"}'::jsonb
  )
RETURNING
  id;
