-- BLOCK delete_annotated_submissions
WITH
  removed AS (
    DELETE FROM submissions AS s USING variants AS v,
    submission_file_annotation_sources AS src
    WHERE
      v.id = s.variant_id
      AND v.instance_question_id = ANY ($instance_question_ids::bigint[])
      AND src.submission_id = s.id
    RETURNING
      s.id
  )
UPDATE submission_file_annotation_renditions AS r
SET
  created_at = CURRENT_TIMESTAMP - INTERVAL '2 days'
FROM
  submission_file_annotation_sources AS f
  JOIN removed ON removed.id = f.submission_id
WHERE
  r.id = f.rendition_id
  AND r.pdf_key IS NOT NULL;
