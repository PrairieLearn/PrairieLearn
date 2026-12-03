-- BLOCK lock_windows
-- Creates the row on first use, with windows that have already ended (which stay so if the first
-- report is a retry of one recorded before this table existed), and locks it until the
-- transaction ends. RETURNING reads the clock after the lock is taken, so a report that waited for
-- the lock is dated after any window the other report started.
INSERT INTO
  course_agent_usage_windows AS w (user_id, session_started_at, week_started_at)
VALUES
  ($user_id, '-infinity', '-infinity')
ON CONFLICT (user_id) DO UPDATE
SET
  -- A no-op update that locks an existing row; DO NOTHING would neither lock nor return it.
  user_id = excluded.user_id
RETURNING
  clock_timestamp() AS now;

-- BLOCK advance_windows
UPDATE course_agent_usage_windows
SET
  session_started_at = CASE
    WHEN session_started_at + make_interval(secs => $session_seconds) <= $now THEN $now
    ELSE session_started_at
  END,
  week_started_at = CASE
    WHEN week_started_at + make_interval(secs => $week_seconds) <= $now THEN $now
    ELSE week_started_at
  END
WHERE
  user_id = $user_id
  AND (
    session_started_at + make_interval(secs => $session_seconds) <= $now
    OR week_started_at + make_interval(secs => $week_seconds) <= $now
  );

-- BLOCK select_window_costs
-- A window that has ended has no reset time, since the next request starts a new one.
SELECT
  win.name,
  CASE
    WHEN win.started_at + make_interval(secs => win.seconds) > $now THEN win.started_at + make_interval(secs => win.seconds)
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
