-- BLOCK select_instance_question_for_manual_grading
SELECT
  iq.id AS instance_question_id,
  aq.id AS assessment_question_id,
  aq.manual_rubric_id,
  aq.max_points,
  aq.max_auto_points,
  aq.max_manual_points,
  q.qid,
  (
    SELECT
      s.id
    FROM
      variants AS v
      JOIN submissions AS s ON (s.variant_id = v.id)
    WHERE
      v.instance_question_id = iq.id
      AND (
        $submission_id::bigint IS NULL
        OR s.id = $submission_id::bigint
      )
    ORDER BY
      s.date DESC,
      s.id DESC
    LIMIT
      1
  ) AS submission_id,
  EXISTS (
    SELECT
      1
    FROM
      variants AS v
      JOIN submissions AS s ON (s.variant_id = v.id)
    WHERE
      v.instance_question_id = iq.id
  ) AS has_any_submission
FROM
  instance_questions AS iq
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ai.assessment_id = $assessment_id
  AND iq.id = $instance_question_id
  AND aq.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  )
FOR NO KEY UPDATE OF
  ai;

-- BLOCK select_active_rubric_item_ids
SELECT
  ri.id
FROM
  rubrics AS r
  JOIN rubric_items AS ri ON (ri.rubric_id = r.id)
WHERE
  r.id = $rubric_id
  AND r.deleted_at IS NULL
  AND ri.deleted_at IS NULL;

-- BLOCK select_graded_instance_question_points
SELECT
  iq.points,
  iq.manual_points,
  iq.auto_points
FROM
  instance_questions AS iq
WHERE
  iq.id = $instance_question_id;
