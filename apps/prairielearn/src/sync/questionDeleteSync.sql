-- BLOCK would_change_question_catalog
SELECT
  EXISTS (
    SELECT
      1
    FROM
      tags AS t
      JOIN question_tags AS qt ON (qt.tag_id = t.id)
    WHERE
      t.course_id = $course_id
      AND qt.question_id = ANY ($question_ids::bigint[])
      -- Default tags can be materialized as explicit without being in infoCourse.json.
      AND NOT (t.name = ANY ($authored_tags::text[]))
      AND NOT EXISTS (
        SELECT
          1
        FROM
          question_tags AS retained
          JOIN questions AS q ON (q.id = retained.question_id)
        WHERE
          retained.tag_id = t.id
          AND q.deleted_at IS NULL
          AND q.sync_errors IS NULL
          AND NOT (q.id = ANY ($question_ids::bigint[]))
      )
  )
  OR EXISTS (
    SELECT
      1
    FROM
      topics AS t
      JOIN questions AS removed ON (removed.topic_id = t.id)
    WHERE
      t.course_id = $course_id
      AND t.implicit
      AND removed.id = ANY ($question_ids::bigint[])
      AND NOT EXISTS (
        SELECT
          1
        FROM
          questions AS q
        WHERE
          q.topic_id = t.id
          AND q.deleted_at IS NULL
          AND q.sync_errors IS NULL
          AND NOT (q.id = ANY ($question_ids::bigint[]))
      )
  );
