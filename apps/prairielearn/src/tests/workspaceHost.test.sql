-- BLOCK insert_workspace
INSERT INTO
  workspaces (
    id,
    state,
    workspace_host_id,
    launch_uuid,
    launch_port
  )
VALUES
  (
    $id,
    $state,
    $workspace_host_id,
    $launch_uuid,
    $launch_port
  )
RETURNING
  *;

-- BLOCK prepare_workspace_host_inventory
UPDATE workspace_hosts
SET
  load_count = 1;

SELECT
  setval(
    'workspace_hosts_id_seq',
    (
      SELECT
        MAX(id)
      FROM
        workspace_hosts
    )
  );
