-- BLOCK select_published_files
SELECT
  r.id,
  r.grading_job_id,
  r.file_name,
  s.id AS submission_id,
  r.kind,
  CASE
    WHEN $include_document THEN derived.source_sha256
  END AS source_sha256,
  CASE
    WHEN $include_document
    AND r.kind IN ('html', 'code') THEN derived.presentation
  END AS presentation,
  CASE
    WHEN $include_document THEN r.document
  END AS document,
  CASE
    WHEN $include_pdf THEN COALESCE(r.pdf, derived.pdf)
  END AS pdf
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN LATERAL (
    SELECT
      p.grading_job_id,
      gj.grading_method = 'Manual'
      AND gj.graded_at IS NOT NULL AS graded_manually
    FROM
      grading_jobs AS gj
      JOIN submission_file_annotation_publications AS p ON (p.grading_job_id = gj.id)
    WHERE
      gj.submission_id = s.id
      AND gj.deleted_at IS NULL
      -- Pick the release before looking for its files. A regrade that clears
      -- every annotation must not bring back files from an earlier grade.
      AND (
        $historical_grading_job_id::bigint IS NULL
        OR gj.id = $historical_grading_job_id
      )
    ORDER BY
      gj.id DESC
    LIMIT
      1
  ) AS selected_release ON (
    NOT $for_history
    OR selected_release.graded_manually
  )
  JOIN submission_file_annotation_revisions AS r ON (
    r.grading_job_id = selected_release.grading_job_id
  )
  LEFT JOIN submission_file_annotation_renditions AS derived ON (derived.id = r.rendition_id)
WHERE
  (
    NOT $include_pdf
    OR r.kind NOT IN ('html', 'code')
  )
  AND s.id = ANY ($submission_ids::bigint[])
  AND r.kind = ANY ($supported_kinds::text[])
  AND (
    $variant_id::bigint IS NULL
    OR v.id = $variant_id
  )
  AND (
    $instance_question_id::bigint IS NULL
    OR v.instance_question_id = $instance_question_id
  )
  AND (
    $revision_id::bigint IS NULL
    OR r.id = $revision_id
  )
ORDER BY
  s.id,
  r.file_name,
  r.kind;
