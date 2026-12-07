-- BLOCK update_workspace_rebooted_at_now
UPDATE workspaces AS w
SET
  rebooted_at = now()
WHERE
  w.id = $workspace_id;
