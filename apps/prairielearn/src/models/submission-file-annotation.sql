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

-- BLOCK lock_submission_for_rubric_item
SELECT
  s.id
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN rubric_items AS ri ON (ri.rubric_id = aq.manual_rubric_id)
WHERE
  ri.id = $rubric_item_id
  AND ri.deleted_at IS NULL
  AND s.id = $submission_id
  AND iq.assessment_question_id = $assessment_question_id
  AND ai.assessment_id = $assessment_id
  AND aq.assessment_id = $assessment_id
  AND aq.deleted_at IS NULL
  AND v.course_instance_id = $course_instance_id
  AND v.broken IS NOT TRUE
FOR UPDATE OF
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

-- BLOCK write_annotation
INSERT INTO
  submission_file_annotations (
    submission_id,
    file_name,
    kind,
    source_sha256,
    document,
    revision,
    created_by,
    updated_by
  )
VALUES
  (
    $submission_id,
    $file_name,
    $kind,
    $source_sha256,
    $document,
    1,
    $user_id,
    $user_id
  )
ON CONFLICT (submission_id, file_name, kind, source_sha256) DO UPDATE
SET
  document = EXCLUDED.document,
  revision = submission_file_annotations.revision + 1,
  updated_at = CURRENT_TIMESTAMP,
  updated_by = EXCLUDED.updated_by
WHERE
  submission_file_annotations.revision = $expected_revision
RETURNING
  id,
  revision;

-- BLOCK select_draft_versions_and_files
SELECT
  CASE
    WHEN $include_files THEN (
      SELECT
        jsonb_agg(file)
      FROM
        submissions AS s
        CROSS JOIN LATERAL jsonb_path_query(
          s.submitted_answer,
          'strict $._files[*]',
          '{}',
          TRUE
        ) AS file
      WHERE
        s.id = $submission_id
        AND file ->> 'name' = ANY (versions.names)
    )
  END AS files,
  versions.drafts
FROM
  (
    SELECT
      jsonb_agg(
        jsonb_build_object(
          'fileName',
          d.file_name,
          'kind',
          d.kind,
          'sourceSha256',
          d.source_sha256,
          'revision',
          d.revision,
          'hasAnnotations',
          CASE
            WHEN d.kind IN ('html', 'code') THEN jsonb_array_length(d.document -> 'annotations') > 0
            ELSE jsonb_path_exists(d.document, '$.annotations.*[*]')
          END,
          'referencedRubricItemIds',
          ARRAY(
            SELECT
              ri.id::text
            FROM
              rubric_items AS ri
            WHERE
              ri.rubric_id = aq.manual_rubric_id
              AND ri.deleted_at IS NULL
              AND ri.id::text IN (
                SELECT
                  jsonb_array_elements_text(
                    jsonb_path_query_array(
                      d.document,
                      CASE
                        WHEN d.kind IN ('html', 'code') THEN '$.annotations[*].rubricEvidence.rubricItemId'::jsonpath
                        ELSE '$.annotations.*[*].rubricEvidence.rubricItemId'::jsonpath
                      END
                    )
                  )
              )
          )
        )
      ) AS drafts,
      array_agg(DISTINCT d.file_name) AS names
    FROM
      submission_file_annotations AS d
      JOIN submissions AS s ON (s.id = d.submission_id)
      JOIN variants AS v ON (v.id = s.variant_id)
      JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
      JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
    WHERE
      d.submission_id = $submission_id
      AND d.kind = ANY ($supported_kinds::text[])
  ) AS versions
WHERE
  versions.drafts IS NOT NULL;

-- BLOCK insert_publication
INSERT INTO
  submission_file_annotation_publications (grading_job_id)
SELECT
  $grading_job_id
WHERE
  $has_drafts
  OR EXISTS (
    SELECT
      1
    FROM
      grading_jobs AS gj
      JOIN submission_file_annotation_publications AS p ON (p.grading_job_id = gj.id)
    WHERE
      gj.submission_id = $submission_id
      AND gj.deleted_at IS NULL
  );

-- BLOCK publish_file
INSERT INTO
  submission_file_annotation_revisions (
    grading_job_id,
    file_name,
    kind,
    draft_revision,
    document,
    rendition_id
  )
VALUES
  (
    $grading_job_id,
    $file_name,
    $kind,
    $draft_revision,
    $document::jsonb,
    (
      SELECT
        r.id
      FROM
        submission_file_annotation_sources AS f
        JOIN submission_file_annotation_renditions AS r ON r.id = f.rendition_id
      WHERE
        f.submission_id = $submission_id
        AND f.file_name = $file_name
        AND r.kind = $kind
        AND r.source_sha256 = $source_sha256
        AND r.code_language IS NOT DISTINCT FROM $code_language
    )
  );
