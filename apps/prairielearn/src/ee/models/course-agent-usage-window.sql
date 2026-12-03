-- BLOCK advance_windows
-- clock_timestamp() is read after the row lock is taken, so a concurrent report that waited for
-- the lock is dated after any window the other report started.
INSERT INTO
  course_agent_usage_windows AS w (user_id, session_started_at, week_started_at)
VALUES
  ($user_id, clock_timestamp(), clock_timestamp())
ON CONFLICT (user_id) DO UPDATE
SET
  session_started_at = CASE
    WHEN w.session_started_at + make_interval(secs => $session_seconds) <= clock_timestamp() THEN clock_timestamp()
    ELSE w.session_started_at
  END,
  week_started_at = CASE
    WHEN w.week_started_at + make_interval(secs => $week_seconds) <= clock_timestamp() THEN clock_timestamp()
    ELSE w.week_started_at
  END
  -- Skip rewriting the row when neither window ended; the row is still locked.
WHERE
  w.session_started_at + make_interval(secs => $session_seconds) <= clock_timestamp()
  OR w.week_started_at + make_interval(secs => $week_seconds) <= clock_timestamp();

-- BLOCK select_window_costs
-- Expiry is judged here, with the clock that advanced the windows. A window that has ended has no
-- reset time, since the next request starts a new one.
SELECT
  win.name AS
window
,
  CASE
    WHEN win.started_at + make_interval(secs => win.seconds) > clock_timestamp() THEN win.started_at + make_interval(secs => win.seconds)
  END AS resets_at,
  coalesce(sum(r.cost), 0) AS cost
FROM
  course_agent_usage_windows AS w
  CROSS JOIN LATERAL (
    VALUES
      (
        'session',
        w.session_started_at,
        $session_seconds::double precision
      ),
      (
        'week',
        w.week_started_at,
        $week_seconds::double precision
      )
  ) AS win (name, started_at, seconds)
  LEFT JOIN course_agent_usage_reports AS r ON (
    r.user_id = w.user_id
    AND r.created_at >= win.started_at
  )
WHERE
  w.user_id = $user_id
GROUP BY
  win.name,
  win.started_at,
  win.seconds;
