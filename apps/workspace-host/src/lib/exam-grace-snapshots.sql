-- BLOCK select_pending_snapshots
SELECT
  s.id,
  s.workspace_id,
  s.workspace_version,
  s.deadline,
  w.version AS current_version,
  w.launch_uuid,
  w.state
FROM
  workspace_exam_grace_snapshots AS s
  JOIN workspaces AS w ON (w.id = s.workspace_id)
  JOIN workspace_hosts AS wh ON (wh.id = w.workspace_host_id)
WHERE
  wh.instance_id = $instance_id
  AND s.captured_at IS NULL
  AND s.capture_error IS NULL
  AND s.deadline <= now() + interval '1 day'
  AND (
    $snapshot_id::bigint IS NULL
    OR s.id = $snapshot_id
  )
  AND EXISTS (
    SELECT
      1
    FROM
      workspace_exam_grace_sources src
      JOIN assessment_instances ai ON ai.id = src.assessment_instance_id
      LEFT JOIN pt_reservations r ON r.id = src.reservation_id
      LEFT JOIN pt_enrollments pe ON pe.id = r.enrollment_id
    WHERE
      src.workspace_id = s.workspace_id
      AND src.workspace_version = s.workspace_version
      AND ai.open
      AND (
        src.reservation_id IS NULL
        OR (
          pe.user_id = src.user_id
          AND r.access_start IS NOT NULL
          AND r.access_end IS NOT NULL
        )
      )
      AND date_trunc(
        'milliseconds',
        LEAST(ai.date_limit, r.access_end),
        'UTC'
      ) = s.deadline
  );

-- BLOCK lock_workspace
SELECT
  id
FROM
  workspaces
WHERE
  id = $workspace_id
FOR NO KEY UPDATE;

-- BLOCK lock_current_launch
SELECT
  w.id
FROM
  workspaces w
  JOIN workspace_hosts wh ON wh.id = w.workspace_host_id
WHERE
  w.id = $workspace_id
  AND w.version = $version
  AND w.launch_uuid = $launch_uuid
  AND wh.instance_id = $instance_id
  AND w.state IN ('running', 'launching')
FOR NO KEY UPDATE OF
  w;

-- BLOCK select_and_lock_snapshot
SELECT
  s.id,
  s.workspace_id,
  s.workspace_version,
  s.deadline,
  w.version AS current_version,
  w.launch_uuid,
  w.state,
  COALESCE(q.workspace_graded_files, '{}') AS workspace_graded_files
FROM
  workspace_exam_grace_snapshots AS s
  JOIN workspaces AS w ON (w.id = s.workspace_id)
  JOIN workspace_hosts AS wh ON (wh.id = w.workspace_host_id)
  JOIN variants AS v ON (v.workspace_id = w.id)
  JOIN questions AS q ON (q.id = v.question_id)
WHERE
  s.id = $snapshot_id
  AND wh.instance_id = $instance_id
  AND s.captured_at IS NULL
  AND s.capture_error IS NULL
FOR NO KEY UPDATE OF
  s;

-- BLOCK complete_snapshot
UPDATE workspace_exam_grace_snapshots
SET
  captured_at = $captured_at,
  capture_error = NULL
WHERE
  id = $snapshot_id;

-- BLOCK fail_snapshot
WITH
  owned_workspace AS (
    SELECT
      w.id
    FROM
      workspaces w
      JOIN workspace_hosts wh ON wh.id = w.workspace_host_id
    WHERE
      w.id = $workspace_id
      AND wh.instance_id = $instance_id
    FOR NO KEY UPDATE OF
      w
  )
UPDATE workspace_exam_grace_snapshots s
SET
  capture_error = $capture_error
FROM
  owned_workspace w
WHERE
  s.id = $snapshot_id
  AND s.workspace_id = w.id
  AND s.captured_at IS NULL
  AND s.capture_error IS NULL;
