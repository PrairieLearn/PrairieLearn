-- BLOCK select_group_work_assessment
SELECT
  a.id
FROM
  assessments AS a
  JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
WHERE
  a.course_instance_id = 1
  AND aset.abbreviation = 'HW'
  AND a.group_work IS TRUE;

-- BLOCK group_counts
SELECT
  (
    count(DISTINCT g.id) FILTER (
      WHERE
        g.deleted_at IS NULL
    )
  )::integer AS groups,
  (
    count(DISTINCT gu.group_id) FILTER (
      WHERE
        g.deleted_at IS NULL
    )
  )::integer AS groups_with_members,
  count(DISTINCT gu.user_id)::integer AS users,
  count(gu.user_id)::integer AS memberships
FROM
  group_configs AS gc
  JOIN groups AS g ON g.group_config_id = gc.id
  LEFT JOIN group_users AS gu ON gu.group_id = g.id
WHERE
  gc.assessment_id = $assessment_id;

-- BLOCK set_enrollment_status_by_uid
UPDATE enrollments AS e
SET
  status = $status
FROM
  users AS u
WHERE
  u.id = e.user_id
  AND u.uid = $uid
  AND e.course_instance_id = 1;
