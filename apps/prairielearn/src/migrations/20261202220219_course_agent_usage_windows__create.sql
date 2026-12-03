-- Each user's current course agent usage windows. A window starts with the first request after
-- the previous one ended, and only usage recorded since its start counts toward its limit.
CREATE TABLE IF NOT EXISTS course_agent_usage_windows (
  user_id bigint PRIMARY KEY REFERENCES users ON UPDATE CASCADE ON DELETE CASCADE,
  session_started_at timestamptz NOT NULL,
  week_started_at timestamptz NOT NULL
);
