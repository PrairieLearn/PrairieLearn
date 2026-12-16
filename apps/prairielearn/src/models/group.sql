-- BLOCK select_group_config_for_assessment
SELECT
  *
FROM
  team_configs
WHERE
  assessment_id = $assessment_id
  AND deleted_at IS NULL;

-- BLOCK select_groups_for_config
WITH
  assessment_groups AS (
    SELECT
      g.id,
      g.name,
      EXISTS (
        SELECT
          1
        FROM
          assessment_instances AS ai
        WHERE
          ai.assessment_id = gc.assessment_id
          AND ai.team_id = g.id
      ) AS has_assessment_instance
    FROM
      teams AS g
      JOIN team_configs AS gc ON (gc.id = g.team_config_id)
    WHERE
      g.deleted_at IS NULL
      AND g.team_config_id = $group_config_id
  ),
  assessment_group_users AS (
    SELECT
      g.id AS team_id,
      COUNT(u.uid)::integer AS size,
      jsonb_agg(jsonb_build_object('uid', u.uid, 'id', u.id)) AS users
    FROM
      assessment_groups AS g
      JOIN team_users AS gu ON (gu.team_id = g.id)
      JOIN users AS u ON (u.id = gu.user_id)
    GROUP BY
      g.id
  )
SELECT
  ag.id AS group_id,
  ag.name,
  ag.has_assessment_instance,
  COALESCE(agu.size, 0) AS size,
  COALESCE(agu.users, '[]'::jsonb) AS users
FROM
  assessment_groups AS ag
  LEFT JOIN assessment_group_users AS agu ON (agu.team_id = ag.id)
ORDER BY
  ag.id;

-- BLOCK select_group_by_id
WITH
  group_users AS (
    SELECT
      jsonb_agg(jsonb_build_object('uid', u.uid, 'id', u.id)) AS users,
      COUNT(u.uid)::integer AS size
    FROM
      team_users AS gu
      JOIN users AS u ON (u.id = gu.user_id)
    WHERE
      gu.team_id = $group_id
  )
SELECT
  g.id AS group_id,
  g.name,
  EXISTS (
    SELECT
      1
    FROM
      assessment_instances AS ai
    WHERE
      ai.assessment_id = tc.assessment_id
      AND ai.team_id = g.id
  ) AS has_assessment_instance,
  COALESCE(gu.size, 0) AS size,
  COALESCE(gu.users, '[]'::jsonb) AS users
FROM
  teams AS g
  JOIN team_configs AS tc ON (tc.id = g.team_config_id)
  LEFT JOIN group_users AS gu ON TRUE
WHERE
  g.id = $group_id
  AND g.deleted_at IS NULL
  AND tc.assessment_id = $assessment_id
  AND tc.deleted_at IS NULL;

-- BLOCK select_group_role_names_for_assessment
SELECT
  role_name
FROM
  team_roles
WHERE
  assessment_id = $assessment_id
ORDER BY
  id;

-- BLOCK select_uids_not_in_group
SELECT
  u.uid
FROM
  teams AS g
  JOIN team_users AS gu ON gu.team_id = g.id
  AND g.team_config_id = $group_config_id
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
