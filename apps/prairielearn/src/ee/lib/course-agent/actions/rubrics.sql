-- BLOCK select_assessment_question_by_id_for_assessment
SELECT
  aq.id,
  aq.manual_rubric_id,
  aq.max_points,
  aq.max_manual_points,
  q.qid
FROM
  assessment_questions AS aq
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  aq.assessment_id = $assessment_id
  AND aq.id = $assessment_question_id
  AND aq.deleted_at IS NULL;

-- BLOCK select_assessment_questions_by_qid_for_assessment
SELECT
  aq.id,
  aq.manual_rubric_id,
  aq.max_points,
  aq.max_manual_points,
  q.qid
FROM
  assessment_questions AS aq
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  aq.assessment_id = $assessment_id
  AND q.qid = $qid
  AND aq.deleted_at IS NULL
  AND q.deleted_at IS NULL;

-- BLOCK select_rubric_item_ids_by_rubric_id
SELECT
  id
FROM
  rubric_items
WHERE
  rubric_id = $rubric_id;
