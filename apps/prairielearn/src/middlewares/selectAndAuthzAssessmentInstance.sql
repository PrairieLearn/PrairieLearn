-- BLOCK select_and_auth
WITH
  file_list AS (
    SELECT
      coalesce(
        jsonb_agg(
          f
          ORDER BY
            f.created_at
        ),
        '[]'::jsonb
      ) AS list
    FROM
      files AS f
    WHERE
      f.assessment_instance_id = $assessment_instance_id
      AND f.instance_question_id IS NULL
      AND f.deleted_at IS NULL
  )
SELECT
  to_jsonb(ai) AS assessment_instance,
  to_jsonb(u) AS instance_user,
  e.id AS instance_enrollment_id,
  users_get_displayed_role (u.id, ci.id) AS instance_role,
  to_jsonb(a) AS assessment,
  to_jsonb(aset) AS assessment_set,
  to_jsonb(aai) AS authz_result,
  fl.list AS file_list,
  to_jsonb(g) AS instance_group,
  teams_uid_list (g.id) AS instance_group_uid_list
FROM
  assessment_instances AS ai
  JOIN assessments AS a ON (a.id = ai.assessment_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
  LEFT JOIN teams AS g ON (g.id = ai.team_id) -- Ignore deleted_at, as we want to show the team even if it's deleted
  LEFT JOIN users AS u ON (u.id = ai.user_id) -- Only used for non-team instances
  LEFT JOIN enrollments AS e ON (
    e.user_id = ai.user_id
    AND e.course_instance_id = ci.id
  )
  JOIN LATERAL authz_assessment_instance (ai.id, $authz_data, $req_date, a.team_work) AS aai ON TRUE
  CROSS JOIN file_list AS fl
WHERE
  ai.id = $assessment_instance_id
  AND ci.id = $course_instance_id;
