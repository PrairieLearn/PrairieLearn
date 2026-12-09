-- Re-invitations used to clear user_id and set pending_uid to the student's UID.
-- The invite audit event records the user the enrollment was bound to. Skip rows
-- whose pending identity no longer matches that user, or whose user has since
-- gained another enrollment in the course instance.
--
-- Pre-invitation historical enrollments have `created_at IS NULL` and were not
-- backfilled with `first_joined_at`, so match either `first_joined_at IS NOT NULL`
-- or `created_at IS NULL` (mirroring the `enrollments` check constraint).
--
-- Repeat the state guards on target `e` in addition to `candidate`: under READ
-- COMMITTED, Postgres EPQ re-evaluates predicates on the update target `e` (not
-- the `FROM` alias `candidate`) if another transaction concurrently modifies `e`.
-- BLOCK bind_reinvited_enrollments
UPDATE enrollments AS e
SET
  user_id = u.id,
  pending_uid = NULL
FROM
  enrollments AS candidate
  JOIN LATERAL (
    SELECT
      (ae.old_row ->> 'user_id')::bigint AS user_id
    FROM
      audit_events AS ae
    WHERE
      ae.enrollment_id = candidate.id
      AND ae.table_name = 'enrollments'
      AND ae.row_id = candidate.id
      AND ae.action = 'update'
      AND ae.action_detail IN ('invited', 'invited_by_manual_sync')
      AND ae.old_row ->> 'user_id' IS NOT NULL
    ORDER BY
      ae.id DESC
    LIMIT
      1
  ) AS previous ON TRUE
  JOIN users AS u ON (u.id = previous.user_id)
WHERE
  e.id = candidate.id
  AND candidate.id >= $start
  AND candidate.id <= $end
  AND candidate.status IN ('invited', 'rejected')
  AND candidate.user_id IS NULL
  AND (
    candidate.first_joined_at IS NOT NULL
    OR candidate.created_at IS NULL
  )
  AND candidate.pending_uid = u.uid
  AND candidate.pending_uin IS NULL
  AND candidate.pending_name IS NULL
  AND candidate.pending_email IS NULL
  AND candidate.pending_lti13_sub IS NULL
  AND e.status IN ('invited', 'rejected')
  AND e.user_id IS NULL
  AND (
    e.first_joined_at IS NOT NULL
    OR e.created_at IS NULL
  )
  AND e.pending_uid = u.uid
  AND e.pending_uin IS NULL
  AND e.pending_name IS NULL
  AND e.pending_email IS NULL
  AND e.pending_lti13_sub IS NULL
  AND NOT EXISTS (
    SELECT
      1
    FROM
      enrollments AS other
    WHERE
      other.user_id = u.id
      AND other.course_instance_id = e.course_instance_id
  );
