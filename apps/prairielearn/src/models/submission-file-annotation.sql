-- BLOCK select_source
SELECT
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
SELECT
  kind,
  presentation,
  CASE
    WHEN $include_pdf THEN pdf
  END AS pdf
FROM
  submission_file_annotation_renditions
WHERE
  submission_id = $submission_id
  AND file_name = $file_name
  AND kind = $kind
  AND source_sha256 = $source_sha256;

-- BLOCK insert_rendition
INSERT INTO
  submission_file_annotation_renditions (
    submission_id,
    file_name,
    kind,
    source_sha256,
    pdf,
    presentation
  )
VALUES
  (
    $submission_id,
    $file_name,
    $kind,
    $source_sha256,
    $pdf,
    $presentation::jsonb
  )
ON CONFLICT (submission_id, file_name, kind, source_sha256) DO NOTHING;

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
