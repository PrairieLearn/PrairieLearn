-- BLOCK delete_usage
DELETE FROM course_agent_usage_reports
WHERE
  user_id = $user_id;

-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);
