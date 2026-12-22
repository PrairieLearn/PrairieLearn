-- BLOCK delete_abandoned_rendition
-- Unlinked rows may still be uploading. A retained grade also pins its rendition.
WITH
  abandoned AS (
    SELECT
      r.id
    FROM
      submission_file_annotation_renditions AS r
    WHERE
      r.created_at < CURRENT_TIMESTAMP - INTERVAL '1 day'
      AND r.id > $after_id
      AND NOT EXISTS (
        SELECT
          1
        FROM
          submission_file_annotation_sources
        WHERE
          rendition_id = r.id
      )
      AND NOT EXISTS (
        SELECT
          1
        FROM
          submission_file_annotation_revisions
        WHERE
          rendition_id = r.id
      )
    ORDER BY
      r.id
    LIMIT
      1
    FOR UPDATE
      SKIP LOCKED
  )
DELETE FROM submission_file_annotation_renditions AS r USING abandoned
WHERE
  r.id = abandoned.id
RETURNING
  r.id,
  r.pdf_key;
