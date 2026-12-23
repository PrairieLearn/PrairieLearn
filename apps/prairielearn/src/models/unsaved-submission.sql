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
    EXTRACT(
      EPOCH
      FROM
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
    EXTRACT(
      EPOCH
      FROM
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
    EXTRACT(
      EPOCH
      FROM
        updated_at
    )
  ) = $revision;

-- BLOCK select_unsaved_submissions_for_assessment_instance
SELECT
  jsonb_build_object(
    'id',
    us.id,
    'updated_at',
    us.updated_at,
    'instance_question_id',
    us.instance_question_id,
    'variant_id',
    us.variant_id,
    'user_id',
    us.user_id,
    'credit',
    us.credit
  ) AS unsaved_submission,
  to_jsonb(u.*) AS user,
  v.broken_at IS NOT NULL AS variant_invalidated,
  iq.assessment_instance_id,
  concat(
    us.id,
    ':',
    EXTRACT(
      EPOCH
      FROM
        us.updated_at
    )
  ) AS revision
FROM
  unsaved_submissions AS us
  JOIN users AS u ON (u.id = us.user_id)
  JOIN variants AS v ON (
    v.id = us.variant_id
    AND v.instance_question_id = us.instance_question_id
  )
  JOIN questions AS q ON (q.id = v.question_id)
  JOIN instance_questions AS iq ON (iq.id = us.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN courses AS c ON (c.id = ci.course_id)
WHERE
  ai.assessment_id = $assessment_id
  AND ai.id = $assessment_instance_id
  AND q.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL
  AND c.deleted_at IS NULL
ORDER BY
  us.instance_question_id ASC,
  us.updated_at DESC,
  us.id ASC;

-- BLOCK select_optional_unsaved_submission_for_assessment
SELECT
  to_jsonb(us.*) AS unsaved_submission,
  to_jsonb(u.*) AS user,
  to_jsonb(v.*) AS variant,
  to_jsonb(q.*) AS question,
  to_jsonb(iq.*) AS instance_question,
  iq.assessment_instance_id,
  EXISTS (
    SELECT
      1
    FROM
      submissions AS s
      JOIN grading_jobs AS gj ON (gj.submission_id = s.id)
    WHERE
      s.variant_id = us.variant_id
      AND s.date > us.updated_at
      AND gj.grading_requested_at IS NOT NULL
      AND gj.graded_at IS NULL
      AND gj.grading_request_canceled_at IS NULL
  ) AS has_newer_submission_being_graded,
  concat(
    us.id,
    ':',
    EXTRACT(
      EPOCH
      FROM
        us.updated_at
    )
  ) AS revision
FROM
  unsaved_submissions AS us
  JOIN users AS u ON (u.id = us.user_id)
  JOIN variants AS v ON (
    v.id = us.variant_id
    AND v.instance_question_id = us.instance_question_id
  )
  JOIN questions AS q ON (q.id = v.question_id)
  JOIN instance_questions AS iq ON (iq.id = us.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN courses AS c ON (c.id = ci.course_id)
WHERE
  us.id = $unsaved_submission_id
  AND ai.assessment_id = $assessment_id
  AND q.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL
  AND c.deleted_at IS NULL;
