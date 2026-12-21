-- BLOCK set_workspace_launch
UPDATE workspaces
SET
  state = $state::enum_workspace_state,
  launch_uuid = $launch_uuid
WHERE
  id = $workspace_id;
