-- BLOCK select_source_courses
SELECT
  c.id AS course_id,
  c.institution_id
FROM
  courses AS c
WHERE
  c.deleted_at IS NULL
  AND (
    nullif(c.sharing_name, '') IS NOT NULL
    OR c.example_course
  )
  AND EXISTS (
    SELECT
      1
    FROM
      questions AS q
    WHERE
      q.course_id = c.id
      AND q.deleted_at IS NULL
      AND q.draft IS FALSE
      AND (
        q.share_publicly
        OR q.share_source_publicly
      )
  );

-- BLOCK select_questions
SELECT
  q.id,
  q.course_id,
  coalesce(nullif(q.title, ''), q.qid, 'Untitled question') AS title,
  coalesce(
    c.short_name,
    c.title,
    c.sharing_name,
    'Example course'
  ) AS course_name,
  i.short_name AS institution_name,
  row_to_json(t) AS topic
FROM
  questions AS q
  JOIN courses AS c ON (c.id = q.course_id)
  JOIN institutions AS i ON (i.id = c.institution_id)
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
  AND strpos(
    lower(
      coalesce(nullif(q.title, ''), q.qid, 'Untitled question')
    ),
    lower($search)
  ) > 0
ORDER BY
  title,
  q.id
LIMIT
  $limit
OFFSET
  $offset;
