-- BLOCK create_tables
CREATE TABLE workspace_hosts (id BIGINT PRIMARY KEY, instance_id TEXT);

CREATE TABLE workspaces (
  id BIGINT PRIMARY KEY,
  workspace_host_id BIGINT,
  version BIGINT,
  launch_uuid TEXT,
  state TEXT
);

CREATE TABLE questions (
  id BIGINT PRIMARY KEY,
  workspace_graded_files TEXT[]
);

CREATE TABLE variants (
  id BIGINT PRIMARY KEY,
  workspace_id BIGINT,
  question_id BIGINT
);

CREATE TABLE workspace_exam_grace_snapshots (
  id BIGINT PRIMARY KEY,
  workspace_id BIGINT,
  workspace_version BIGINT,
  deadline TIMESTAMPTZ,
  captured_at TIMESTAMPTZ,
  capture_error TEXT
);

-- BLOCK insert_workspaces
WITH
  inserted_host AS (
    INSERT INTO
      workspace_hosts
    VALUES
      (1, 'snapshot-test')
  ),
  inserted_question AS (
    INSERT INTO
      questions
    VALUES
      (1, ARRAY['*.py'])
  ),
  inserted_workspaces AS (
    INSERT INTO
      workspaces
    SELECT
      id,
      1,
      1,
      'launch-' || id,
      CASE
        WHEN id = 3 THEN 'launching'
        ELSE 'running'
      END
    FROM
      generate_series(1, $count::integer) AS id
    RETURNING
      id
  ),
  inserted_variants AS (
    INSERT INTO
      variants
    SELECT
      id,
      id AS workspace_id,
      1
    FROM
      inserted_workspaces
  )
INSERT INTO
  workspace_exam_grace_snapshots
SELECT
  id,
  id AS workspace_id,
  1,
  $deadline::timestamptz,
  NULL,
  NULL
FROM
  inserted_workspaces;

-- BLOCK finish_launch
UPDATE workspaces
SET
  state = 'running'
WHERE
  state = 'launching';

-- BLOCK select_snapshots
SELECT
  captured_at,
  capture_error
FROM
  workspace_exam_grace_snapshots
ORDER BY
  id;

-- BLOCK change_launch_uuid
UPDATE workspaces
SET
  launch_uuid = 'different-launch'
WHERE
  id = 1;

-- BLOCK reassign_workspace
WITH
  new_host AS (
    INSERT INTO
      workspace_hosts (id, instance_id)
    VALUES
      (2, 'new-host')
    RETURNING
      id
  )
UPDATE workspaces
SET
  workspace_host_id = new_host.id,
  launch_uuid = 'new-launch'
FROM
  new_host
WHERE
  workspaces.id = 1;
