-- BLOCK lock_submission
SELECT
  s.id
FROM
  submissions AS s
  JOIN variants AS v ON v.id = s.variant_id
  JOIN instance_questions AS iq ON iq.id = v.instance_question_id
WHERE
  s.id = $submission_id
  AND iq.assessment_question_id = $assessment_question_id
  AND v.broken IS NOT TRUE
FOR UPDATE OF
  s;

-- BLOCK select_state
SELECT
  d.grade,
  COALESCE(d.revision, 0) AS revision,
  d.base_version,
  md5(
    ROW (
      EXTRACT(
        EPOCH
        FROM
          iq.modified_at
      ),
      EXTRACT(
        EPOCH
        FROM
          s.modified_at
      ),
      aq.max_points,
      aq.max_manual_points,
      aq.max_auto_points,
      aq.manual_rubric_id,
      EXTRACT(
        EPOCH
        FROM
          r.modified_at
      ),
      last_grade.id
    )::text
  ) AS current_version,
  last_grade.id IS NOT NULL AS published,
  s.id = (
    SELECT
      latest.id
    FROM
      variants AS lv
      JOIN submissions AS latest ON latest.variant_id = lv.id
    WHERE
      lv.instance_question_id = iq.id
    ORDER BY
      lv.date DESC,
      latest.date DESC,
      latest.id DESC
    LIMIT
      1
  ) AS is_latest
FROM
  submissions AS s
  JOIN variants AS v ON v.id = s.variant_id
  JOIN instance_questions AS iq ON iq.id = v.instance_question_id
  JOIN assessment_questions AS aq ON aq.id = iq.assessment_question_id
  LEFT JOIN rubrics AS r ON r.id = aq.manual_rubric_id
  LEFT JOIN manual_grading_drafts AS d ON d.submission_id = s.id
  LEFT JOIN LATERAL (
    SELECT
      gj.id
    FROM
      grading_jobs AS gj
    WHERE
      gj.submission_id = s.id
      AND gj.grading_method = 'Manual'
      AND gj.graded_at IS NOT NULL
      AND gj.deleted_at IS NULL
    ORDER BY
      gj.id DESC
    LIMIT
      1
  ) AS last_grade ON TRUE
WHERE
  s.id = $submission_id
  AND aq.id = $assessment_question_id
  AND aq.deleted_at IS NULL
  AND v.broken IS NOT TRUE;

-- BLOCK write_draft
-- Keep the counter when a draft is cleared so an old tab cannot restart it.
INSERT INTO
  manual_grading_drafts (
    submission_id,
    revision,
    base_version,
    grade,
    updated_by
  )
VALUES
  (
    $submission_id,
    1,
    $base_version,
    $grade::jsonb,
    $user_id
  )
ON CONFLICT (submission_id) DO UPDATE
SET
  revision = manual_grading_drafts.revision + 1,
  grade = EXCLUDED.grade,
  base_version = EXCLUDED.base_version,
  updated_by = EXCLUDED.updated_by,
  updated_at = CURRENT_TIMESTAMP
RETURNING
  revision;
