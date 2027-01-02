-- BLOCK get_instance_question
SELECT
  *
FROM
  instance_questions
WHERE
  id = $iqId;

-- BLOCK latest_rubric_grading
SELECT
  s.manual_rubric_grading_id
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
WHERE
  v.instance_question_id = $iqId
ORDER BY
  s.date DESC,
  s.id DESC
LIMIT
  1;
