-- BLOCK course_issue
SELECT
  instructor_message
FROM
  issues
WHERE
  variant_id = $variant_id
  AND course_caused;

-- BLOCK grading_job
SELECT
  *
FROM
  grading_jobs
WHERE
  submission_id = $submission_id;
