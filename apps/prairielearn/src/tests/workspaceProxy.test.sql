-- BLOCK select_workspace_question_id
SELECT
  id
FROM
  questions
WHERE
  qid = 'workspace'
  AND deleted_at IS NULL;

-- BLOCK mark_workspace_running
UPDATE workspaces
SET
  state = 'running',
  hostname = $hostname
WHERE
  id = $workspace_id;

-- BLOCK create_lockdown_browser_location
WITH
  new_center AS (
    INSERT INTO
      pt_centers
    DEFAULT VALUES
    RETURNING
      id
  ),
  new_location AS (
    INSERT INTO
      pt_locations (
        center_id,
        filter_networks,
        lockdown_browser_enabled
      )
    SELECT
      id,
      TRUE,
      TRUE
    FROM
      new_center
    RETURNING
      id
  )
INSERT INTO
  pt_location_networks (location_id, network)
SELECT
  id,
  '10.0.0.0/16'
FROM
  new_location
RETURNING
  location_id;
