-- BLOCK select_roster_member_identities
SELECT
  member.sub,
  to_jsonb(u.*) AS user,
  COALESCE(member.email ~ i.uid_regexp, FALSE) AS email_is_valid_uid
FROM
  UNNEST(
    $subs::text[],
    $uins::text[],
    $emails::text[],
    $names::text[]
  ) AS member (sub, uin, email, name)
  JOIN institutions AS i ON (i.id = $institution_id)
  LEFT JOIN lti13_users AS lu ON (
    lu.lti13_instance_id = $lti13_instance_id
    AND lu.sub = member.sub
  )
  LEFT JOIN users AS user_by_uin ON (
    user_by_uin.uin = member.uin
    AND user_by_uin.institution_id = i.id
  )
  LEFT JOIN users AS u ON (u.id = COALESCE(lu.user_id, user_by_uin.id))
ORDER BY
  member.name,
  member.sub;

-- BLOCK select_enrollments_with_users
SELECT
  to_jsonb(e.*) AS enrollment,
  to_jsonb(u.*) AS user
FROM
  enrollments AS e
  LEFT JOIN users AS u ON (u.id = e.user_id)
WHERE
  e.course_instance_id = $course_instance_id
ORDER BY
  COALESCE(u.uid, e.pending_uid),
  e.id;
