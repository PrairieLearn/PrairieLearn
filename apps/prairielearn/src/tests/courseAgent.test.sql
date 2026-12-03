-- BLOCK move_usage_back
WITH
  moved_windows AS (
    UPDATE course_agent_usage_windows
    SET
      session_started_at = session_started_at - make_interval(hours => $hours),
      week_started_at = week_started_at - make_interval(hours => $hours)
    WHERE
      user_id = $user_id
  )
UPDATE course_agent_usage_reports
SET
  created_at = created_at - make_interval(hours => $hours)
WHERE
  user_id = $user_id;
