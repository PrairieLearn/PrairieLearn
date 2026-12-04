-- BLOCK select_pending_snapshots
SELECT
  s.id,
  s.workspace_id,
  s.workspace_version,
  s.deadline
FROM
  workspace_exam_grace_snapshots s
  JOIN workspaces w ON w.id = s.workspace_id
WHERE
  w.workspace_host_id IS NULL
  AND s.captured_at IS NULL
  AND s.capture_error IS NULL
  AND s.deadline <= now() + interval '10 seconds';

-- BLOCK lock_workspace
SELECT
  id
FROM
  workspaces
WHERE
  id = $workspace_id
FOR NO KEY UPDATE;

-- BLOCK select_and_lock_snapshot
SELECT
  to_jsonb(s.*) AS snapshot,
  to_jsonb(w.*) AS workspace,
  COALESCE(q.workspace_graded_files, '{}') AS graded_files
FROM
  workspace_exam_grace_snapshots s
  JOIN workspaces w ON w.id = s.workspace_id
  JOIN variants v ON v.workspace_id = w.id
  JOIN questions q ON q.id = v.question_id
WHERE
  s.id = $id
  AND w.workspace_host_id IS NULL
  AND s.captured_at IS NULL
  AND s.capture_error IS NULL
FOR NO KEY UPDATE OF
  s;

-- BLOCK complete_snapshot
UPDATE workspace_exam_grace_snapshots
SET
  captured_at = $captured_at
WHERE
  id = $id;

-- BLOCK fail_snapshot
UPDATE workspace_exam_grace_snapshots
SET
  capture_error = 'The workspace files could not be captured at the exam deadline.'
WHERE
  id = $id
  AND captured_at IS NULL;
