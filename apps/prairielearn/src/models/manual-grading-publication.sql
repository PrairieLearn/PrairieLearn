-- BLOCK select_publication_data
-- A grading job only records fields that were supplied. Read the resolved
-- scores and feedback after applying the grade, before releasing the locks.
WITH
  selected_grading AS (
    SELECT
      rg.*,
      r.replace_auto_points
    FROM
      grading_jobs AS gj
      JOIN rubric_gradings AS rg ON rg.id = gj.manual_rubric_grading_id
      JOIN rubrics AS r ON r.id = rg.rubric_id
    WHERE
      gj.id = $grading_job_id
  ),
  item AS (
    SELECT
      ri.id,
      ri.points,
      COALESCE(rgi.score, 0) AS score,
      COALESCE(rgi.score <> 0, FALSE) AS applied,
      ri.always_show_to_students AS "alwaysShowToStudents",
      ri.show_to_students AS "showToStudents",
      ri.description,
      COALESCE(ri.explanation, '') AS explanation
    FROM
      selected_grading AS rg
      JOIN rubric_items AS ri ON ri.rubric_id = rg.rubric_id
      LEFT JOIN rubric_grading_items AS rgi ON rgi.rubric_grading_id = rg.id
      AND rgi.rubric_item_id = ri.id
    WHERE
      ri.deleted_at IS NULL
    ORDER BY
      ri.number,
      ri.id
  ),
  criteria AS (
    SELECT
      jsonb_agg(item) AS items,
      bool_or(
        item.description LIKE '%{{%'
        OR item.explanation LIKE '%{{%'
      ) AS has_templates,
      bool_or(
        item.description LIKE '%submitted_answers%'
        OR item.explanation LIKE '%submitted_answers%'
      ) AS uses_answers
    FROM
      item
  ),
  rubric AS (
    SELECT
      rg.rubric_id AS id,
      rg.starting_points AS "startingPoints",
      rg.min_points AS "minPoints",
      rg.max_extra_points AS "maxExtraPoints",
      rg.adjust_points AS "adjustmentPoints",
      rg.computed_points AS "computedPoints",
      rg.replace_auto_points AS "replaceAutoPoints",
      COALESCE(criteria.items, '[]'::jsonb) AS items
    FROM
      selected_grading AS rg
      CROSS JOIN criteria
  )
SELECT
  COALESCE(iq.points, 0) AS points,
  COALESCE(iq.manual_points, 0) AS "manualPoints",
  COALESCE(iq.auto_points, 0) AS "autoPoints",
  COALESCE(aq.max_points, 0) AS "maxPoints",
  COALESCE(aq.max_manual_points, 0) AS "maxManualPoints",
  COALESCE(aq.max_auto_points, 0) AS "maxAutoPoints",
  COALESCE(s.feedback ->> 'manual', '') AS feedback,
  to_jsonb(rubric) AS rubric,
  -- Avoid transferring answers (including base64 files) for static rubrics.
  CASE
    WHEN criteria.has_templates THEN jsonb_build_object(
      'params',
      COALESCE(s.params, '{}'::jsonb),
      'correct_answers',
      COALESCE(s.true_answer, '{}'::jsonb),
      'submitted_answers',
      CASE
        WHEN criteria.uses_answers THEN s.submitted_answer
      END
    )
  END AS template_data
FROM
  grading_jobs AS gj
  JOIN submissions AS s ON s.id = gj.submission_id
  JOIN variants AS v ON v.id = s.variant_id
  JOIN instance_questions AS iq ON iq.id = v.instance_question_id
  JOIN assessment_questions AS aq ON aq.id = iq.assessment_question_id
  CROSS JOIN criteria
  LEFT JOIN rubric ON TRUE
WHERE
  gj.id = $grading_job_id
  AND gj.grading_method = 'Manual'
  AND gj.deleted_at IS NULL
  AND gj.graded_at IS NOT NULL
  AND aq.deleted_at IS NULL;

-- BLOCK insert_publication
INSERT INTO
  manual_grading_publications (grading_job_id, grade)
VALUES
  ($grading_job_id, $grade::jsonb);

-- BLOCK list_history
SELECT
  s.id AS "submissionId",
  v.id AS "variantId",
  COALESCE(s.date, v.date) AS "submittedAt",
  ARRAY(
    SELECT
      file ->> 'name'
    FROM
      jsonb_path_query(
        s.submitted_answer,
        'strict $._files[*]',
        '{}',
        TRUE
      ) WITH ORDINALITY AS f (file, position)
    WHERE
      jsonb_typeof(file -> 'name') = 'string'
      AND file ->> 'name' <> ''
      AND jsonb_typeof(file -> 'contents') = 'string'
      AND file -> 'contents' <> '""'::jsonb
    GROUP BY
      file ->> 'name'
      -- Downloads identify files by name alone.
    HAVING
      count(*) = 1
    ORDER BY
      min(position)
  ) AS "fileNames",
  ARRAY(
    SELECT
      jsonb_build_object(
        'gradingJobId',
        gj.id,
        'gradedAt',
        gj.graded_at,
        'graderName',
        COALESCE(u.name, u.uid, 'Unknown grader'),
        'grade',
        p.grade,
        -- Older grading jobs describe a change and may omit unchanged fields.
        -- Do not fill those gaps with values from a later grade.
        'legacy',
        CASE
          WHEN p.grading_job_id IS NULL THEN jsonb_build_object(
            'manualPoints',
            NULLIF(gj.manual_points, 'NaN'),
            'autoPoints',
            NULLIF(gj.auto_points, 'NaN'),
            'feedback',
            gj.feedback ->> 'manual',
            'score',
            NULLIF(gj.score, 'NaN')
          )
        END,
        'files',
        ARRAY(
          SELECT
            jsonb_build_object(
              'id',
              r.id,
              'fileName',
              r.file_name,
              'kind',
              r.kind
            )
          FROM
            submission_file_annotation_revisions AS r
          WHERE
            r.grading_job_id = gj.id
            AND r.kind = ANY ($supported_kinds::text[])
          ORDER BY
            r.file_name,
            r.kind
        )
      )
    FROM
      grading_jobs AS gj
      LEFT JOIN users AS u ON u.id = COALESCE(gj.graded_by, gj.auth_user_id)
      LEFT JOIN manual_grading_publications AS p ON p.grading_job_id = gj.id
    WHERE
      gj.submission_id = s.id
      AND gj.grading_method = 'Manual'
      AND gj.graded_at IS NOT NULL
      AND gj.deleted_at IS NULL
    ORDER BY
      (gj.graded_at, gj.id) DESC
  ) AS publications
FROM
  variants AS v
  JOIN submissions AS s ON s.variant_id = v.id
WHERE
  v.instance_question_id = $instance_question_id
ORDER BY
  v.date DESC,
  s.date DESC,
  s.id DESC;
