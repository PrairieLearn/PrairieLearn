-- BLOCK select_source_courses
SELECT
  c.id AS course_id,
  c.institution_id,
  coalesce(
    nullif(c.short_name, ''),
    nullif(c.title, ''),
    nullif(c.sharing_name, ''),
    'Example course'
  ) AS course_name,
  bool_or(nullif(q.workspace_image, '') IS NOT NULL) AS has_workspace_questions,
  bool_or(nullif(q.workspace_image, '') IS NULL) AS has_other_questions
FROM
  courses AS c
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
  c.id
ORDER BY
  course_name,
  c.id;

-- BLOCK select_questions
WITH
  eligible_questions AS (
    SELECT
      q.id,
      q.course_id,
      coalesce(nullif(q.title, ''), q.qid, 'Untitled question') AS title,
      CASE
        WHEN starts_with(q.qid, 'template/') THEN 'template'
        WHEN q.grading_method = 'External' THEN 'autograder'
        ELSE 'element'
      END AS type
    FROM
      questions AS q
      JOIN courses AS c ON (c.id = q.course_id)
    WHERE
      q.course_id = ANY ($course_ids::bigint[])
      AND (
        $course_id::bigint IS NULL
        OR q.course_id = $course_id
      )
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
      strpos(lower(title), lower($search)) > 0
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
  ) AS questions
FROM
  matching_questions;
