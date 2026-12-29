-- BLOCK submission_grading_failed
SELECT
  broken IS TRUE
  OR (
    graded_at IS NOT NULL
    AND gradable IS FALSE
  )
FROM
  submissions
WHERE
  id = $submission_id;
