-- BLOCK select_group_config_for_assessment
SELECT
  *
FROM
  group_configs
WHERE
  assessment_id = $assessment_id
  AND deleted_at IS NULL;

-- BLOCK select_groups_for_config
WITH
  assessment_groups AS (
    SELECT
      g.id,
      g.name,
      g.course_instance_id
    FROM
      groups AS g
    WHERE
      g.deleted_at IS NULL
      AND g.group_config_id = $group_config_id
  ),
  assessment_group_users AS (
    SELECT
      g.id AS group_id,
      COUNT(u.uid)::integer AS size,
      jsonb_agg(
        jsonb_build_object('uid', u.uid, 'id', u.id, 'enrollment_id', e.id)
      ) AS users
    FROM
      assessment_groups AS g
      JOIN group_users AS gu ON (gu.group_id = g.id)
      JOIN users AS u ON (u.id = gu.user_id)
      LEFT JOIN enrollments AS e ON (
        u.id = e.user_id
        AND e.course_instance_id = g.course_instance_id
      )
    GROUP BY
      g.id
  )
SELECT
  ag.id AS group_id,
  ag.name,
  COALESCE(agu.size, 0) AS size,
  COALESCE(agu.users, '[]'::jsonb) AS users
FROM
  assessment_groups AS ag
  LEFT JOIN assessment_group_users AS agu ON (agu.group_id = ag.id)
ORDER BY
  ag.id;

-- BLOCK select_group_by_id
WITH
  member_summary AS (
    SELECT
      jsonb_agg(
        jsonb_build_object('uid', u.uid, 'id', u.id, 'enrollment_id', e.id)
      ) AS users,
      COUNT(u.uid)::integer AS size
    FROM
      group_users AS gu
      JOIN users AS u ON (u.id = gu.user_id)
      JOIN teams AS g ON (g.id = gu.team_id)
      LEFT JOIN enrollments AS e ON (
        u.id = e.user_id
        AND e.course_instance_id = g.course_instance_id
      )
    WHERE
      gu.group_id = $group_id
  )
SELECT
  g.id AS group_id,
  g.name,
  COALESCE(ms.size, 0) AS size,
  COALESCE(ms.users, '[]'::jsonb) AS users
FROM
  groups AS g
  JOIN group_configs AS gc ON (gc.id = g.group_config_id)
  LEFT JOIN member_summary AS ms ON TRUE
WHERE
  g.id = $group_id
  AND g.deleted_at IS NULL
  AND gc.assessment_id = $assessment_id
  AND gc.deleted_at IS NULL;

-- BLOCK select_group_role_names_for_assessment
SELECT
  role_name
FROM
  group_roles
WHERE
  assessment_id = $assessment_id
ORDER BY
  id;

-- BLOCK select_uids_not_in_group
SELECT
  u.uid
FROM
  groups AS g
  JOIN group_users AS gu ON gu.group_id = g.id
  AND g.group_config_id = $group_config_id
  AND g.deleted_at IS NULL
  RIGHT JOIN enrollments AS e ON e.user_id = gu.user_id -- noqa: CV08
  JOIN users AS u ON u.id = e.user_id
WHERE
  g.id IS NULL
  AND e.course_instance_id = $course_instance_id
  AND e.status = 'joined'
  AND NOT users_is_instructor_in_course_instance (e.user_id, e.course_instance_id)
ORDER BY
  u.uid;
