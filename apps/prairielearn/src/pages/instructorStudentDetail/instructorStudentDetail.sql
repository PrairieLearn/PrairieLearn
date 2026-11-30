-- BLOCK select_student_info
SELECT
  to_jsonb(e.*) AS enrollment,
  to_jsonb(ci.*) AS course_instance,
  to_jsonb(u.*) AS user,
  CASE
    WHEN u.id IS NULL THEN 'None'
    WHEN users_is_instructor_in_course_instance (u.id, ci.id) THEN 'Staff'
    ELSE 'Student'
  END AS role
FROM
  enrollments AS e
  JOIN course_instances AS ci ON (ci.id = e.course_instance_id)
  -- The audit event proves the account was bound to this enrollment before
  -- re-inviting cleared user_id. A pending UID alone does not prove this.
  LEFT JOIN users AS u ON (
    u.id = COALESCE(
      e.user_id,
      (
        SELECT
          (ae.old_row ->> 'user_id')::bigint
        FROM
          audit_events AS ae
        WHERE
          ae.enrollment_id = e.id
          AND ae.row_id = e.id
          AND ae.course_instance_id = e.course_instance_id
          AND ae.table_name = 'enrollments'
          AND ae.action = 'update'
          AND ae.action_detail IN ('invited', 'invited_by_manual_sync')
          AND ae.old_row ->> 'user_id' IS NOT NULL
        ORDER BY
          ae.id DESC
        LIMIT
          1
      )
    )
  )
WHERE
  e.id = $enrollment_id;
