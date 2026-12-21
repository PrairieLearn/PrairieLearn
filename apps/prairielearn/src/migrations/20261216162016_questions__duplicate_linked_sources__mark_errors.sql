-- Preserve the identities and metadata of duplicate links created by earlier
-- development builds. Course sync can clear the errors once the files agree.
WITH
  active_links AS (
    SELECT
      id,
      count(*) OVER (
        PARTITION BY
          course_id,
          linked_source_course_uuid,
          linked_source_question_uuid
      ) AS links_to_source
    FROM
      questions
    WHERE
      linked_source_course_uuid IS NOT NULL
      AND deleted_at IS NULL
      AND sync_errors IS NULL
  )
UPDATE questions AS q
SET
  sync_errors = 'Multiple questions in this course link to the same source. Keep one link to the source in the course files and sync again.'
FROM
  active_links AS l
WHERE
  q.id = l.id
  AND l.links_to_source > 1;
