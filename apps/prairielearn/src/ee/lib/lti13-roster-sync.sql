-- A linked user without a UIN isn't a conflict, since nothing contradicts the link. Their UIN is
-- filled in the next time they log in through their institution.
-- BLOCK select_subs_with_conflicting_users
SELECT
  member.sub
FROM
  UNNEST($subs::text[], $uins::text[]) AS member (sub, uin)
  JOIN lti13_users AS lu ON (
    lu.lti13_instance_id = $lti13_instance_id
    AND lu.sub = member.sub
  )
  JOIN users AS user_by_sub ON (user_by_sub.id = lu.user_id)
  LEFT JOIN users AS user_by_uin ON (
    user_by_uin.uin = member.uin
    AND user_by_uin.institution_id = $institution_id
  )
WHERE
  user_by_sub.uin != member.uin
  OR user_by_uin.id != user_by_sub.id;

-- BLOCK select_lti13_links
SELECT
  to_jsonb(lci.*) AS lti13_course_instance,
  to_jsonb(li.*) AS lti13_instance
FROM
  lti13_course_instances AS lci
  JOIN lti13_instances AS li ON (li.id = lci.lti13_instance_id)
WHERE
  lci.course_instance_id = $course_instance_id
  AND li.deleted_at IS NULL
ORDER BY
  lci.id DESC;
