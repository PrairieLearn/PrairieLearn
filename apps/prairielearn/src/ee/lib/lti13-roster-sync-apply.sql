-- BLOCK insert_invited_enrollments
INSERT INTO
  enrollments (
    course_instance_id,
    status,
    lti13_course_instance_id,
    pending_lti13_sub,
    pending_uin,
    pending_name,
    pending_email
  )
SELECT
  $course_instance_id,
  'invited',
  $lti13_course_instance_id,
  member.sub,
  member.uin,
  member.name,
  member.email
FROM
  UNNEST(
    $subs::text[],
    $uins::text[],
    $names::text[],
    $emails::text[]
  ) AS member (sub, uin, name, email)
RETURNING
  *;

-- An enrollment that belongs to a user keeps its pending fields empty.
-- BLOCK invite_existing_enrollments
UPDATE enrollments AS e
SET
  status = 'invited',
  removed_by_roster = FALSE,
  lti13_course_instance_id = $lti13_course_instance_id,
  first_joined_at = LEAST(e.first_joined_at, member.first_joined_at),
  pending_lti13_sub = CASE
    WHEN e.user_id IS NULL THEN member.sub
  END,
  pending_uin = CASE
    WHEN e.user_id IS NULL THEN member.uin
  END,
  pending_name = CASE
    WHEN e.user_id IS NULL THEN member.name
  END,
  pending_email = CASE
    WHEN e.user_id IS NULL THEN member.email
  END
FROM
  UNNEST(
    $enrollment_ids::bigint[],
    $subs::text[],
    $uins::text[],
    $names::text[],
    $emails::text[],
    $first_joined_ats::timestamptz[]
  ) AS member (
    enrollment_id,
    sub,
    uin,
    name,
    email,
    first_joined_at
  )
WHERE
  e.id = member.enrollment_id
RETURNING
  e.*;

-- BLOCK remove_enrollments
UPDATE enrollments
SET
  status = 'removed',
  removed_by_roster = TRUE
WHERE
  id = ANY ($enrollment_ids::bigint[])
RETURNING
  *;

-- BLOCK delete_invitations
DELETE FROM enrollments
WHERE
  id = ANY ($enrollment_ids::bigint[])
  AND user_id IS NULL
RETURNING
  *;
