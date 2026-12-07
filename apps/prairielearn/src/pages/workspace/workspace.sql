-- BLOCK increment_workspace_version
UPDATE workspaces AS w
SET
  version = version + 1,
  -- The reset may have waited on a deadline capture before acquiring the workspace lock.
  reset_at = clock_timestamp()
WHERE
  w.id = $workspace_id;

-- BLOCK update_workspace_rebooted_at_now
UPDATE workspaces AS w
SET
  rebooted_at = now()
WHERE
  w.id = $workspace_id;
