-- BLOCK upsert_unsaved_submission
INSERT INTO
  unsaved_submissions (
    variant_id,
    instance_question_id,
    user_id,
    credit,
    raw_submitted_answer,
    uuid
  )
SELECT
  v.id AS variant_id,
  iq.id AS instance_question_id,
  $user_id,
  $credit,
  $raw_submitted_answer,
  $uuid
FROM
  variants AS v
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
WHERE
  v.id = $variant_id
  AND iq.id = $instance_question_id
  AND v.open
  AND v.broken_at IS NULL
  AND iq.open
  AND ai.open
ON CONFLICT (instance_question_id, user_id) DO UPDATE
SET
  updated_at = statement_timestamp(),
  variant_id = EXCLUDED.variant_id,
  credit = EXCLUDED.credit,
  raw_submitted_answer = EXCLUDED.raw_submitted_answer,
  uuid = EXCLUDED.uuid;

-- BLOCK delete_unsaved_submission
DELETE FROM unsaved_submissions
WHERE
  instance_question_id = $instance_question_id
  AND user_id = $user_id
  AND uuid = $uuid;

-- BLOCK select_optional_unsaved_submission
SELECT
  us.*,
  concat(
    us.id,
    ':',
    extract(
      epoch
      from
        us.updated_at
    )
  ) AS revision
FROM
  unsaved_submissions AS us
WHERE
  us.instance_question_id = $instance_question_id
  AND us.user_id = $user_id
  AND us.variant_id = $variant_id;

-- BLOCK select_optional_unsaved_submission_metadata
SELECT
  updated_at,
  concat(
    id,
    ':',
    extract(
      epoch
      from
        updated_at
    )
  ) AS revision
FROM
  unsaved_submissions
WHERE
  instance_question_id = $instance_question_id
  AND user_id = $user_id
  AND variant_id = $variant_id;

-- BLOCK delete_unsaved_submission_revision
DELETE FROM unsaved_submissions
WHERE
  instance_question_id = $instance_question_id
  AND user_id = $user_id
  AND variant_id = $variant_id
  AND concat(
    id,
    ':',
    extract(
      epoch
      from
        updated_at
    )
  ) = $revision;
