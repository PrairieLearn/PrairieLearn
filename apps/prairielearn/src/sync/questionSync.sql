-- BLOCK select_questions_for_files
SELECT
  file_path,
  (
    SELECT
      to_jsonb(q.*)
    FROM
      questions AS q
    WHERE
      q.course_id = $course_id
      AND q.deleted_at IS NULL
      AND starts_with(file_path, 'questions/' || q.qid || '/')
    ORDER BY
      length(q.qid)
    LIMIT
      1
  ) AS question
FROM
  unnest($file_paths::text[]) AS files (file_path);

-- BLOCK select_catalog_validity
SELECT
  c.sync_errors IS NULL AS is_info_course_valid,
  NOT EXISTS (
    SELECT
      1
    FROM
      questions AS q
    WHERE
      q.course_id = c.id
      AND q.id != $question_id
      AND q.deleted_at IS NULL
      AND q.sync_errors IS NOT NULL
  ) AS other_questions_valid
FROM
  courses AS c
WHERE
  c.id = $course_id;

-- BLOCK question_identity_exists
SELECT
  EXISTS (
    SELECT
      1
    FROM
      questions
    WHERE
      course_id = $course_id
      AND (
        uuid = $uuid
        OR (
          qid = $qid
          AND deleted_at IS NULL
        )
      )
  );
