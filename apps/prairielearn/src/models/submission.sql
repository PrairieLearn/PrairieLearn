-- BLOCK select_submission_variant_id
SELECT
  variant_id
FROM
  submissions
WHERE
  id = $submission_id;

-- BLOCK select_latest_submission_raw_answer
SELECT
  raw_submitted_answer
FROM
  submissions
WHERE
  variant_id = $variant_id
ORDER BY
  id DESC
LIMIT
  1;

-- BLOCK select_submission
SELECT
  *
FROM
  submissions
WHERE
  id = $submission_id;

-- BLOCK select_latest_submission_workspace_files
SELECT
  COALESCE(
    (
      SELECT
        jsonb_path_query_array(
          submitted_answer,
          '$._files[*] ? (@.source == "workspace")'
        )
      FROM
        submissions
      WHERE
        variant_id = $variant_id
      ORDER BY
        id DESC
      LIMIT
        1
    ),
    '[]'::jsonb
  );
