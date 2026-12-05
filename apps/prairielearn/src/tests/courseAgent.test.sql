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

-- BLOCK delete_usage
WITH
  deleted_windows AS (
    DELETE FROM course_agent_usage_windows
    WHERE
      user_id = $user_id
  )
DELETE FROM course_agent_usage_reports
WHERE
  user_id = $user_id;

-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);
