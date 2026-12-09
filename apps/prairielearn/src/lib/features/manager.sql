-- BLOCK is_feature_enabled
SELECT
  enabled
FROM
  feature_grants
WHERE
  name = $name
  AND (
    institution_id IS NULL
    OR $institution_id = institution_id
  )
  AND (
    course_id IS NULL
    OR $course_id = course_id
  )
  AND (
    course_instance_id IS NULL
    OR $course_instance_id = course_instance_id
  )
  AND (
    user_id IS NULL
    OR $user_id = user_id
  )
ORDER BY
  -- This ordering occurs that feature flag precedence works correctly.
  institution_id NULLS LAST,
  course_id NULLS LAST,
  course_instance_id NULLS LAST,
  user_id NULLS LAST
LIMIT
  1;

-- BLOCK select_course_feature_grants
WITH
  grants AS (
    SELECT
      institution_id,
      course_id,
      enabled
    FROM
      feature_grants
    WHERE
      name = $name
      AND course_instance_id IS NULL
      AND user_id IS NULL
  )
SELECT
  c.id,
  CASE
    WHEN $dev_mode THEN c.options
  END AS options,
  coalesce(
    course_grant.enabled,
    institution_grant.enabled,
    global_grant.enabled
  ) AS enabled
FROM
  courses AS c
  LEFT JOIN grants AS course_grant ON (
    course_grant.course_id = c.id
    AND course_grant.institution_id = c.institution_id
  )
  LEFT JOIN grants AS institution_grant ON (
    institution_grant.course_id IS NULL
    AND institution_grant.institution_id = c.institution_id
  )
  LEFT JOIN grants AS global_grant ON (
    global_grant.course_id IS NULL
    AND global_grant.institution_id IS NULL
  )
WHERE
  c.id = ANY ($course_ids::bigint[]);

-- BLOCK update_feature_grant_enabled
INSERT INTO
  feature_grants (
    name,
    enabled,
    institution_id,
    course_id,
    course_instance_id,
    user_id
  )
VALUES
  (
    $name,
    $enabled,
    $institution_id,
    $course_id,
    $course_instance_id,
    $user_id
  )
ON CONFLICT (
  name,
  institution_id,
  course_id,
  course_instance_id,
  user_id
) DO UPDATE
SET
  enabled = EXCLUDED.enabled;

-- BLOCK delete_feature
DELETE FROM feature_grants
WHERE
  name = $name
  AND (
    institution_id IS NULL
    OR $institution_id = institution_id
  )
  AND (
    course_id IS NULL
    OR $course_id = course_id
  )
  AND (
    course_instance_id IS NULL
    OR $course_instance_id = course_instance_id
  )
  AND (
    user_id IS NULL
    OR $user_id = user_id
  );
