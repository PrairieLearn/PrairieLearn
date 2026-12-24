-- BLOCK select_last_job_sequence
SELECT
  *
FROM
  job_sequences
ORDER BY
  start_date DESC
LIMIT
  1;

-- BLOCK select_draft_with_job
SELECT
  id
FROM
  file_edits
WHERE
  job_sequence_id IS NOT NULL
  AND deleted_at IS NULL;
