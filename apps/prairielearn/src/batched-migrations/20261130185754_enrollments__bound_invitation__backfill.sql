-- Re-invitations used to clear user_id and set pending_uid to the student's UID.
-- The invite audit event records the user the enrollment was bound to. Skip rows
-- whose pending identity no longer matches that user, or whose user has since
-- gained another enrollment in the course instance.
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
  AND candidate.first_joined_at IS NOT NULL
  AND candidate.pending_uid = u.uid
  AND candidate.pending_uin IS NULL
  AND candidate.pending_name IS NULL
  AND candidate.pending_email IS NULL
  AND candidate.pending_lti13_sub IS NULL
  AND NOT EXISTS (
    SELECT
      1
    FROM
      enrollments AS other
    WHERE
      other.user_id = u.id
      AND other.course_instance_id = candidate.course_instance_id
  );
