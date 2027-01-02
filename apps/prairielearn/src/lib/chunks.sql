-- BLOCK select_current_course_chunks
SELECT
  chunks.*,
  q.uuid AS question_uuid,
  q.qid AS question_name,
  a.uuid AS assessment_uuid,
  a.short_name AS assessment_name,
  ci.uuid AS course_instance_uuid,
  ci.short_name AS course_instance_name
FROM
  chunks
  LEFT JOIN assessments AS a ON (a.id = chunks.assessment_id)
  LEFT JOIN course_instances AS ci ON (
    ci.id = chunks.course_instance_id
    OR ci.id = a.course_instance_id
  )
  LEFT JOIN questions AS q ON (q.id = chunks.question_id)
WHERE
  chunks.course_id = $course_id
  AND chunks.superseded_at IS NULL
ORDER BY
  chunks.id;

-- BLOCK select_current_question_chunks
SELECT
  c.id,
  q.qid,
  c.deleted
FROM
  chunks AS c
  JOIN questions AS q ON q.id = c.question_id
WHERE
  c.course_id = $course_id
  AND c.type = 'question'
  AND c.superseded_at IS NULL
  AND q.deleted_at IS NULL
  AND q.qid = ANY ($qids::text[]);

-- BLOCK select_current_assessment_client_chunk_ids
SELECT
  id
FROM
  chunks
WHERE
  course_id = $course_id
  AND assessment_id = ANY ($assessment_ids::bigint[])
  AND type = 'clientFilesAssessment'
  AND superseded_at IS NULL;

-- BLOCK select_course_chunks_at_date
SELECT
  chunks.*
FROM
  chunks
WHERE
  chunks.course_id = $course_id
  -- Undated rows predate history and were live from the start.
  AND (
    chunks.created_at IS NULL
    OR chunks.created_at <= $at_date
  )
  AND (
    chunks.superseded_at IS NULL
    OR chunks.superseded_at > $at_date
  )
ORDER BY
  chunks.id;

-- BLOCK select_metadata_for_chunks
SELECT
  chunks.*,
  (chunks_arr ->> 'type')::enum_chunk_type AS type,
  q.qid AS question_name,
  a.short_name AS assessment_name,
  ci.short_name AS course_instance_name
FROM
  JSONB_ARRAY_ELEMENTS($chunks_arr::jsonb) AS chunks_arr
  -- Preserve missing/deleted requests so consumers can remove their runtime paths.
  LEFT JOIN chunks ON (
    chunks.course_id = $course_id
    AND chunks.superseded_at IS NULL
    AND chunks.type = (chunks_arr ->> 'type')::enum_chunk_type
    AND coalesce(chunks.question_id, -1) = coalesce((chunks_arr ->> 'questionId')::bigint, -1)
    AND coalesce(chunks.course_instance_id, -1) = coalesce((chunks_arr ->> 'courseInstanceId')::bigint, -1)
    AND coalesce(chunks.assessment_id, -1) = coalesce((chunks_arr ->> 'assessmentId')::bigint, -1)
  )
  LEFT JOIN assessments AS a ON (a.id = (chunks_arr ->> 'assessmentId')::bigint)
  LEFT JOIN course_instances AS ci ON (
    ci.id = (chunks_arr ->> 'courseInstanceId')::bigint
    OR ci.id = a.course_instance_id
  )
  LEFT JOIN questions AS q ON (q.id = (chunks_arr ->> 'questionId')::bigint);

-- BLOCK select_course_dir
SELECT
  c.path
FROM
  courses AS c
WHERE
  c.id = $course_id
  AND c.deleted_at IS NULL;

-- BLOCK select_template_question_ids
WITH RECURSIVE
  template_questions AS (
    -- non-recursive term that finds the ID of the template question (if any) for question_id
    SELECT
      tq.id,
      tq.qid,
      tq.course_id,
      tq.template_directory
    FROM
      questions AS q
      JOIN questions AS tq ON (
        tq.qid = q.template_directory
        AND tq.course_id = q.course_id
      )
    WHERE
      q.id = $question_id
      AND tq.deleted_at IS NULL
      -- required UNION for a recursive WITH statement
    UNION
    -- recursive term that references template_questions again
    SELECT
      tq.id,
      tq.qid,
      tq.course_id,
      tq.template_directory
    FROM
      template_questions AS q
      JOIN questions AS tq ON (
        tq.qid = q.template_directory
        AND tq.course_id = q.course_id
      )
    WHERE
      tq.deleted_at IS NULL
  )
SELECT
  id
FROM
  template_questions
LIMIT
  100;

-- BLOCK supersede_chunks
UPDATE chunks
SET
  superseded_at = $created_at::timestamptz
WHERE
  course_id = $course_id
  AND id = ANY ($chunk_ids::bigint[])
  AND superseded_at IS NULL;

-- BLOCK insert_chunks
INSERT INTO
  chunks (
    type,
    course_id,
    question_id,
    course_instance_id,
    assessment_id,
    uuid,
    created_at,
    commit_hash,
    content_hash,
    size_compressed,
    size_uncompressed
  )
SELECT
  (chunk ->> 'type')::enum_chunk_type,
  $course_id,
  q.id AS question_id,
  ci.id AS course_instance_id,
  a.id AS assessment_id,
  (chunk ->> 'uuid')::uuid,
  $created_at::timestamptz,
  $commit_hash,
  $dependency_hashes::jsonb ->> (chunk ->> 'type'),
  (chunk ->> 'sizeCompressed')::bigint,
  (chunk ->> 'sizeUncompressed')::bigint
FROM
  JSONB_ARRAY_ELEMENTS($chunks::jsonb) AS chunk
  LEFT JOIN questions AS q ON (
    q.qid = (chunk ->> 'questionName')
    AND q.deleted_at IS NULL
    AND q.course_id = $course_id
  )
  LEFT JOIN course_instances AS ci ON (
    ci.short_name = (chunk ->> 'courseInstanceName')
    AND ci.deleted_at IS NULL
    AND ci.course_id = $course_id
  )
  LEFT JOIN assessments AS a ON (
    a.short_name = (chunk ->> 'assessmentName')
    AND a.deleted_at IS NULL
    AND a.course_instance_id = ci.id
  );

-- BLOCK select_active_assessment_ids_by_short_name
SELECT
  ci.short_name AS course_instance_name,
  a.short_name AS assessment_name,
  a.id AS assessment_id
FROM
  assessments AS a
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL;

-- BLOCK select_active_course_instance_ids
SELECT
  ci.short_name AS course_instance_name,
  ci.id AS course_instance_id
FROM
  course_instances AS ci
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL;
