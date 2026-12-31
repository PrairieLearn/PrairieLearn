-- BLOCK close_instance_question
UPDATE instance_questions
SET
  open = FALSE
WHERE
  id = $instance_question_id;
