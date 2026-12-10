-- BLOCK select_submission_variant_id
SELECT
  variant_id
FROM
  submissions
WHERE
  id = $submission_id;

-- BLOCK select_submission
SELECT
  *
FROM
  submissions
WHERE
  id = $submission_id;

-- BLOCK select_submission_id_by_grace_period_save_uuid
SELECT
  s.id
FROM
  submissions AS s
  JOIN variants AS v ON v.id = s.variant_id
  JOIN instance_questions AS iq ON iq.id = v.instance_question_id
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND s.variant_id = $variant_id
  AND s.auth_user_id = $auth_user_id
  AND s.grace_period_save_uuid = $grace_period_save_uuid;

-- BLOCK select_latest_submission_raw_answer
SELECT
  id,
  raw_submitted_answer
FROM
  submissions
WHERE
  variant_id = $variant_id
ORDER BY
  id DESC
LIMIT
  1;

-- BLOCK select_latest_submission_id
SELECT
  max(id)
FROM
  submissions
WHERE
  variant_id = $variant_id;
