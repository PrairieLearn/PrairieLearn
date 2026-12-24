-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);

-- BLOCK insert_newer_submission
INSERT INTO
  submissions (
    auth_user_id,
    credit,
    date,
    gradable,
    mode,
    raw_submitted_answer,
    submitted_answer,
    variant_id
  )
SELECT
  auth_user_id,
  credit,
  date + interval '1 minute',
  gradable,
  mode,
  jsonb_build_object('c', $answer::text),
  jsonb_build_object('c', $answer::integer),
  variant_id
FROM
  submissions
WHERE
  id = $submission_id;

-- BLOCK require_manual_grading
UPDATE instance_questions
SET
  requires_manual_grading = TRUE
WHERE
  id = $instance_question_id;
