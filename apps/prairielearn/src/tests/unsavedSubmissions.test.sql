-- BLOCK select_unsaved_submission
SELECT
  *
FROM
  unsaved_submissions
WHERE
  instance_question_id = $instance_question_id
  AND user_id = $user_id;

-- BLOCK delete_unsaved_submissions
DELETE FROM unsaved_submissions
WHERE
  instance_question_id = $instance_question_id;
