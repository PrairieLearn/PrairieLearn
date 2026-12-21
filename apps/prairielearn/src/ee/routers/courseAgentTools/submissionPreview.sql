-- BLOCK select_submission_preview_by_submission_id
SELECT
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.tid AS assessment_tid,
  q.qid,
  q.title AS question_title,
  iq.id AS instance_question_id,
  v.id AS variant_id,
  s.id AS submission_id
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND s.id = $submission_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL
  AND q.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_submission_preview_by_instance_question_id
SELECT
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.tid AS assessment_tid,
  q.qid,
  q.title AS question_title,
  iq.id AS instance_question_id,
  latest.variant_id,
  latest.submission_id
FROM
  instance_questions AS iq
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
  LEFT JOIN LATERAL (
    SELECT
      v.id AS variant_id,
      s.id AS submission_id
    FROM
      variants AS v
      JOIN submissions AS s ON (s.variant_id = v.id)
    WHERE
      v.instance_question_id = iq.id
    ORDER BY
      s.date DESC,
      s.id DESC
    LIMIT
      1
  ) AS latest ON (TRUE)
WHERE
  ci.course_id = $course_id
  AND iq.id = $instance_question_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL
  AND q.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_instance_question_render_context
SELECT
  TO_JSONB(ci.*) AS course_instance,
  TO_JSONB(a.*) AS assessment,
  TO_JSONB(ai.*) AS assessment_instance,
  TO_JSONB(aq.*) AS assessment_question,
  TO_JSONB(iq.*) AS instance_question,
  TO_JSONB(q.*) AS question
FROM
  instance_questions AS iq
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND iq.id = $instance_question_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL
  AND q.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_variant_for_instance_question_submission
SELECT
  v.id
FROM
  variants AS v
  JOIN submissions AS s ON (s.variant_id = v.id)
WHERE
  v.instance_question_id = $instance_question_id
  AND (
    $submission_id::bigint IS NULL
    OR s.id = $submission_id::bigint
  )
ORDER BY
  s.date DESC,
  s.id DESC
LIMIT
  1;
