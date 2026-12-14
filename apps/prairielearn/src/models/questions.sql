-- BLOCK select_linked_questions_for_course
SELECT
  q.id,
  c.id AS linked_course_id,
  '@' || c.sharing_name || '/' || q.qid AS qid,
  concat_ws(
    ' · ',
    nullif(c.short_name, ''),
    nullif(c.title, '')
  ) AS source_course_name,
  q.grading_method,
  nullif(q.workspace_image, '') IS NOT NULL AS has_workspace
FROM
  course_question_links AS l
  JOIN questions AS q ON q.id = l.question_id
  JOIN courses AS c ON c.id = q.course_id
WHERE
  l.course_id = $course_id
  AND (
    $question_ids::bigint[] IS NULL
    OR l.question_id = ANY ($question_ids::bigint[])
  )
  AND c.id != l.course_id
  AND c.deleted_at IS NULL
  AND NOT c.example_course
  AND nullif(btrim(c.sharing_name), '') IS NOT NULL
  AND q.deleted_at IS NULL
  AND q.draft IS FALSE
  AND q.share_publicly
  AND nullif(q.qid, '') IS NOT NULL
ORDER BY
  qid,
  q.id;

-- BLOCK select_questions_for_course
WITH
  issue_count AS (
    SELECT
      i.question_id,
      count(*) AS open_issue_count
    FROM
      issues AS i
    WHERE
      i.course_id = $course_id
      AND i.course_caused
      AND i.open
    GROUP BY
      i.question_id
  ),
  visible_questions AS (
    SELECT
      q.id,
      NULL::bigint AS linked_course_id,
      q.qid,
      NULL::text AS source_course_name
    FROM
      questions AS q
    WHERE
      q.course_id = $course_id
    UNION ALL
    SELECT
      l.id,
      l.linked_course_id,
      l.qid,
      l.source_course_name
    FROM
      jsonb_to_recordset($links::jsonb) AS l (
        id bigint,
        linked_course_id bigint,
        qid text,
        source_course_name text
      )
  )
SELECT
  q.id,
  v.qid,
  v.linked_course_id,
  v.source_course_name,
  q.title,
  CASE
    WHEN v.linked_course_id IS NULL THEN q.sync_errors
  END AS sync_errors,
  CASE
    WHEN v.linked_course_id IS NULL THEN q.sync_warnings
  END AS sync_warnings,
  q.grading_method,
  q.external_grading_image,
  q.workspace_image,
  coalesce(q.single_variant, FALSE) AS single_variant,
  coalesce(q.partial_credit, FALSE) AS partial_credit,
  (
    q.preferences_schema IS NOT NULL
    AND q.preferences_schema != '{}'::jsonb
  ) AS has_preferences,
  CASE
    WHEN q.type = 'Freeform' THEN 'v3'
    ELSE 'v2 (' || q.type || ')'
  END AS display_type,
  coalesce(issue_count.open_issue_count, 0)::int AS open_issue_count,
  row_to_json(top) AS topic,
  (
    SELECT
      jsonb_agg(to_jsonb(tags))
    FROM
      question_tags AS qt
      JOIN tags ON (tags.id = qt.tag_id)
    WHERE
      qt.question_id = q.id
  ) AS tags,
  q.share_publicly,
  q.share_source_publicly,
  (
    SELECT
      jsonb_agg(to_jsonb(ss))
    FROM
      sharing_set_questions AS ssq
      JOIN sharing_sets AS ss ON (ss.id = ssq.sharing_set_id)
    WHERE
      ssq.question_id = q.id
      AND v.linked_course_id IS NULL
  ) AS sharing_sets,
  COALESCE(
    (
      SELECT
        jsonb_agg(
          jsonb_build_object(
            'assessment',
            jsonb_build_object(
              'id',
              a.id,
              'course_instance_id',
              a.course_instance_id,
              'number',
              a.number
            ),
            'assessment_set',
            jsonb_build_object(
              'abbreviation',
              aset.abbreviation,
              'color',
              aset.color,
              'name',
              aset.name
            )
          )
          ORDER BY
            aset.number,
            aset.id,
            a.number,
            a.id
        )
      FROM
        assessment_questions AS aq
        JOIN assessments AS a ON (a.id = aq.assessment_id)
        JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
      WHERE
        aq.question_id = q.id
        AND aq.deleted_at IS NULL
        AND a.deleted_at IS NULL
        AND a.course_instance_id = ANY ($course_instance_ids::bigint[])
    ),
    '[]'::jsonb
  ) AS assessments
FROM
  visible_questions AS v
  JOIN questions AS q ON q.id = v.id
  JOIN topics AS top ON (top.id = q.topic_id)
  LEFT JOIN issue_count ON (issue_count.question_id = q.id)
WHERE
  q.deleted_at IS NULL
  AND q.draft IS FALSE
ORDER BY
  v.qid;

-- BLOCK select_course_has_questions
SELECT
  EXISTS (
    SELECT
      1
    FROM
      questions AS q
    WHERE
      q.course_id = $course_id
      AND q.deleted_at IS NULL
      AND q.draft IS FALSE
  );

-- BLOCK select_public_questions_for_course
SELECT
  q.id,
  q.qid,
  q.title,
  q.grading_method,
  q.external_grading_image,
  q.workspace_image,
  coalesce(q.single_variant, FALSE) AS single_variant,
  coalesce(q.partial_credit, FALSE) AS partial_credit,
  (
    q.preferences_schema IS NOT NULL
    AND q.preferences_schema != '{}'::jsonb
  ) AS has_preferences,
  CASE
    WHEN q.type = 'Freeform' THEN 'v3'
    ELSE 'v2 (' || q.type || ')'
  END AS display_type,
  row_to_json(top) AS topic,
  (
    SELECT
      jsonb_agg(to_jsonb(tags))
    FROM
      question_tags AS qt
      JOIN tags ON (tags.id = qt.tag_id)
    WHERE
      qt.question_id = q.id
  ) AS tags,
  q.share_publicly,
  q.share_source_publicly
FROM
  questions AS q
  JOIN topics AS top ON (top.id = q.topic_id)
WHERE
  q.course_id = $course_id
  AND q.deleted_at IS NULL
  AND q.draft IS FALSE
  AND (
    q.share_publicly
    OR q.share_source_publicly
  )
GROUP BY
  q.id,
  top.id
ORDER BY
  q.qid;
