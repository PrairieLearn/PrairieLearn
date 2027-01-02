-- BLOCK select_other_module_uses
SELECT DISTINCT
  am.name,
  CASE
    WHEN $need_default_paths::boolean
    AND am.name = $default_module THEN ci.short_name
  END AS instance,
  CASE
    WHEN $need_default_paths::boolean
    AND am.name = $default_module THEN a.short_name
  END AS short_name
FROM
  assessments AS a
  JOIN course_instances AS ci ON ci.id = a.course_instance_id
  JOIN assessment_modules AS am ON am.id = a.assessment_module_id
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND NOT (a.id = ANY ($assessment_ids::bigint[]))
  AND NULLIF(a.sync_errors, '') IS NULL
  AND (
    am.name <> $default_module
    OR $need_default_paths::boolean
  );

-- BLOCK insert_assessment_modules
INSERT INTO
  assessment_modules (course_id, name, heading, number, implicit)
SELECT
  $course_id,
  (am ->> 0)::text,
  (am ->> 1)::text,
  (am ->> 2)::integer,
  (am ->> 3)::boolean
FROM
  UNNEST($modules::jsonb[]) AS am;

-- BLOCK update_assessment_modules
WITH
  updates AS (
    SELECT
      (am ->> 0)::text AS name,
      (am ->> 1)::text AS heading,
      (am ->> 2)::integer AS number,
      (am ->> 3)::boolean AS implicit
    FROM
      UNNEST($modules::jsonb[]) AS am
  )
UPDATE assessment_modules AS am
SET
  heading = updates.heading,
  number = updates.number,
  implicit = updates.implicit
FROM
  updates
WHERE
  am.course_id = $course_id
  AND am.name = updates.name;

-- BLOCK delete_assessment_modules
DELETE FROM assessment_modules
WHERE
  course_id = $course_id
  AND name = ANY ($modules::text[]);
