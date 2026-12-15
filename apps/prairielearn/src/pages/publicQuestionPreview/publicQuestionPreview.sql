-- BLOCK select_question_metadata
SELECT
  to_jsonb(topic) AS topic,
  ARRAY(
    SELECT
      to_jsonb(t)
    FROM
      question_tags AS qt
      JOIN tags AS t ON (t.id = qt.tag_id)
    WHERE
      qt.question_id = q.id
    ORDER BY
      t.number,
      t.name
  ) AS tags,
  i.long_name AS institution_name
FROM
  questions AS q
  JOIN courses AS c ON (c.id = q.course_id)
  JOIN institutions AS i ON (i.id = c.institution_id)
  LEFT JOIN topics AS topic ON (topic.id = q.topic_id)
WHERE
  q.id = $question_id;
