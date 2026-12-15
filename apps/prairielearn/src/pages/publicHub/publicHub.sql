-- BLOCK select_source_courses
SELECT
  c.id AS course_id,
  c.institution_id,
  i.long_name AS institution_name,
  CASE
    WHEN nullif(btrim(c.title), '') IS NOT NULL
    AND nullif(btrim(c.short_name), '') IS NOT NULL
    AND btrim(c.title) <> btrim(c.short_name) THEN btrim(c.title) || ' (' || btrim(c.short_name) || ')'
    ELSE coalesce(
      nullif(btrim(c.title), ''),
      nullif(btrim(c.short_name), ''),
      nullif(c.sharing_name, ''),
      'Example course'
    )
  END AS course_name,
  bool_or(nullif(q.workspace_image, '') IS NOT NULL) AS has_workspace_questions,
  bool_or(nullif(q.workspace_image, '') IS NULL) AS has_other_questions
FROM
  courses AS c
  JOIN institutions AS i ON (i.id = c.institution_id)
  JOIN questions AS q ON (q.course_id = c.id)
WHERE
  c.deleted_at IS NULL
  AND (
    nullif(c.sharing_name, '') IS NOT NULL
    OR c.example_course
  )
  AND q.deleted_at IS NULL
  AND q.draft IS FALSE
  AND (
    q.share_publicly
    OR q.share_source_publicly
  )
GROUP BY
  c.id,
  i.id
ORDER BY
  course_name,
  c.id;

-- BLOCK select_questions
WITH
  eligible_questions AS (
    SELECT
      q.id,
      q.course_id,
      c.institution_id,
      coalesce(nullif(q.title, ''), q.qid, 'Untitled question') AS title,
      nullif(btrim(t.name), '') AS topic,
      -- Match public preview copy eligibility and public assessment imports.
      (
        q.type = 'Freeform'
        AND (
          q.share_source_publicly
          OR c.template_course
        )
      ) AS can_copy,
      (
        q.share_publicly
        AND NOT c.example_course
        AND nullif(q.qid, '') IS NOT NULL
      ) AS can_reference,
      CASE
        WHEN starts_with(q.qid, 'template/') THEN 'template'
        WHEN q.grading_method = 'External' THEN 'autograder'
        ELSE 'element'
      END AS type
    FROM
      questions AS q
      JOIN courses AS c ON (c.id = q.course_id)
      LEFT JOIN topics AS t ON (t.id = q.topic_id)
    WHERE
      q.course_id = ANY ($course_ids::bigint[])
      AND c.deleted_at IS NULL
      AND (
        nullif(c.sharing_name, '') IS NOT NULL
        OR c.example_course
      )
      AND q.deleted_at IS NULL
      AND q.draft IS FALSE
      AND (
        q.share_publicly
        OR q.share_source_publicly
      )
      AND (
        nullif(q.workspace_image, '') IS NULL
        OR q.course_id = ANY ($workspace_course_ids::bigint[])
      )
  ),
  matching_questions AS (
    SELECT
      *
    FROM
      eligible_questions
    WHERE
      (
        strpos(lower(title), lower($search)) > 0
        OR strpos(lower(topic), lower($search)) > 0
      )
      AND (
        $topic = ''
        OR topic = $topic
      )
      AND (
        $reuse = 'all'
        OR (
          $reuse = 'copy'
          AND can_copy
        )
        OR (
          $reuse = 'reference'
          AND can_reference
        )
      )
      AND (
        $course_id::bigint IS NULL
        OR course_id = $course_id
      )
      AND (
        $institution_id::bigint IS NULL
        OR institution_id = $institution_id
      )
  ),
  page_questions AS (
    SELECT
      id::text AS id,
      course_id::text AS course_id,
      title,
      type
    FROM
      matching_questions
    WHERE
      $type = 'all'
      OR type = $type
    ORDER BY
      lower(title),
      matching_questions.id
    LIMIT
      $limit
    OFFSET
      $offset
  )
SELECT
  jsonb_build_object(
    'all',
    count(*),
    'template',
    count(*) FILTER (
      WHERE
        type = 'template'
    ),
    'element',
    count(*) FILTER (
      WHERE
        type = 'element'
    ),
    'autograder',
    count(*) FILTER (
      WHERE
        type = 'autograder'
    )
  ) AS counts,
  (
    SELECT
      coalesce(
        jsonb_agg(
          p
          ORDER BY
            lower(p.title),
            p.id::bigint
        ),
        '[]'::jsonb
      )
    FROM
      page_questions AS p
  ) AS questions,
  ARRAY(
    SELECT DISTINCT
      topic
    FROM
      eligible_questions
    WHERE
      topic IS NOT NULL
    ORDER BY
      topic
  ) AS topics
FROM
  matching_questions;
