-- BLOCK insert_question_copies
INSERT INTO
  questions (course_id, copied_from_question_id)
SELECT
  course_id,
  $source_question_id
FROM
  unnest($destination_course_ids::bigint[]) AS course_id;
