-- BLOCK select_question
SELECT
  to_jsonb(q.*) AS question,
  to_jsonb(c.*) AS course
FROM
  questions AS q
  JOIN courses AS c ON (c.id = q.course_id)
WHERE
  q.id = $question_id
  AND q.deleted_at IS NULL
  AND q.course_id = $course_id
  AND c.deleted_at IS NULL;

-- BLOCK link_question
INSERT INTO
  course_question_links (course_id, question_id)
VALUES
  ($course_id, $question_id)
ON CONFLICT (course_id, question_id) DO NOTHING;
