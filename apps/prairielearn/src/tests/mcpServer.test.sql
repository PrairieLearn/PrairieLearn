-- BLOCK age_consumed_record
UPDATE oauth_records
SET
  consumed_at = consumed_at - interval '2 minutes'
WHERE
  model = $model
  AND id = $id;

-- BLOCK insert_open_issue
INSERT INTO
  issues (course_id, open, course_caused)
VALUES
  ($course_id, TRUE, TRUE)
RETURNING
  id;
