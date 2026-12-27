-- BLOCK update_workspace
UPDATE workspaces
SET
  state = $state::enum_workspace_state,
  version = $version
WHERE
  id = $workspace_id;
