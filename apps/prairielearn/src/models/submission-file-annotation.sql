-- BLOCK select_source
SELECT
  current_database() AS database_name,
  (
    SELECT
      jsonb_agg(file)
    FROM
      jsonb_path_query(
        s.submitted_answer,
        'strict $._files[*]',
        '{}',
        TRUE
      ) AS file
    WHERE
      file ->> 'name' = $file_name
  ) AS files
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
WHERE
  s.id = $submission_id
  AND (
    $instance_question_id::bigint IS NULL
    OR iq.id = $instance_question_id
  )
  AND iq.assessment_question_id = $assessment_question_id
  AND ai.assessment_id = $assessment_id
  AND aq.assessment_id = $assessment_id
  AND aq.deleted_at IS NULL
  AND v.course_instance_id = $course_instance_id
  AND v.broken IS NOT TRUE
FOR SHARE OF
  s;

-- BLOCK select_rendition
-- Only a linked rendition has completed its upload. A null submission ID looks
-- for a reusable copy while preparing a new file, never when serving a preview.
SELECT
  r.id,
  r.kind,
  r.presentation,
  r.pdf_key
FROM
  submission_file_annotation_renditions AS r
WHERE
  r.kind = $kind
  AND r.source_sha256 = $source_sha256
  AND r.code_language IS NOT DISTINCT FROM $code_language
  AND EXISTS (
    SELECT
      1
    FROM
      submission_file_annotation_sources AS f
    WHERE
      f.rendition_id = r.id
      AND (
        $submission_id::bigint IS NULL
        OR (
          f.submission_id = $submission_id
          AND f.file_name = $file_name
        )
      )
  )
FOR KEY SHARE OF
  r;

-- BLOCK stage_rendition
-- A failed upload can leave an unlinked row. Reset its cleanup grace period on retry.
INSERT INTO
  submission_file_annotation_renditions AS r (
    kind,
    source_sha256,
    code_language,
    pdf_key,
    presentation
  )
VALUES
  (
    $kind,
    $source_sha256,
    $code_language,
    $pdf_key,
    $presentation::jsonb
  )
ON CONFLICT (kind, source_sha256, code_language) DO UPDATE
SET
  created_at = CURRENT_TIMESTAMP,
  presentation = EXCLUDED.presentation,
  pdf_key = EXCLUDED.pdf_key
WHERE
  NOT EXISTS (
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
RETURNING
  id;

-- BLOCK attach_rendition
INSERT INTO
  submission_file_annotation_sources (submission_id, file_name, rendition_id)
VALUES
  ($submission_id, $file_name, $id)
ON CONFLICT DO NOTHING;

-- BLOCK select_annotation
SELECT
  *
FROM
  submission_file_annotations
WHERE
  submission_id = $submission_id
  AND file_name = $file_name
  AND kind = $kind
  AND source_sha256 = $source_sha256
FOR UPDATE;
