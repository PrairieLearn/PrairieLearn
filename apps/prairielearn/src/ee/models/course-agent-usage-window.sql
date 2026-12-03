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
-- A week can restart while a session is underway, so either window can start first.
-- Expiry is judged here, with the clock that advanced the windows.
SELECT
  w.session_started_at + make_interval(secs => $session_seconds) AS session_resets_at,
  w.session_started_at + make_interval(secs => $session_seconds) > clock_timestamp() AS session_active,
  w.week_started_at + make_interval(secs => $week_seconds) AS week_resets_at,
  w.week_started_at + make_interval(secs => $week_seconds) > clock_timestamp() AS week_active,
  coalesce(
    sum(r.cost) FILTER (
      WHERE
        r.created_at >= w.session_started_at
    ),
    0
  ) AS session_cost,
  coalesce(
    sum(r.cost) FILTER (
      WHERE
        r.created_at >= w.week_started_at
    ),
    0
  ) AS week_cost
FROM
  course_agent_usage_windows AS w
  LEFT JOIN course_agent_usage_reports AS r ON (
    r.user_id = w.user_id
    AND r.created_at >= least(w.session_started_at, w.week_started_at)
  )
WHERE
  w.user_id = $user_id
GROUP BY
  w.user_id,
  w.session_started_at,
  w.week_started_at;
