-- BLOCK select_variant_id_for_workspace
SELECT
  id
FROM
  variants
WHERE
  workspace_id = $workspace_id;

-- BLOCK increment_workspace_version
WITH
  reset_workspace AS (
    UPDATE workspaces
    SET
      version = version + 1,
      -- The reset may have waited on a deadline capture before acquiring the workspace lock.
      reset_at = clock_timestamp()
    WHERE
      id = $workspace_id
    RETURNING
      id,
      version,
      reset_at
  )
UPDATE workspace_exam_grace_snapshots AS s
SET
  captured_at = NULL,
  capture_error = 'The workspace was reset before the exam deadline.'
FROM
  reset_workspace AS w
WHERE
  s.workspace_id = w.id
  AND s.workspace_version = w.version - 1
  -- An early capture cannot represent a deadline that occurred after this version ended.
  AND s.deadline >= w.reset_at;
