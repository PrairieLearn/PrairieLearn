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

CREATE TABLE assessment_instances (
  id BIGINT PRIMARY KEY,
  open BOOLEAN,
  date_limit TIMESTAMPTZ
);

CREATE TABLE pt_enrollments (id BIGINT PRIMARY KEY, user_id BIGINT);

CREATE TABLE pt_reservations (
  id BIGINT PRIMARY KEY,
  enrollment_id BIGINT,
  access_start TIMESTAMPTZ,
  access_end TIMESTAMPTZ
);

CREATE TABLE workspace_exam_grace_sources (
  workspace_id BIGINT,
  workspace_version BIGINT,
  user_id BIGINT,
  assessment_instance_id BIGINT,
  reservation_id BIGINT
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
  inserted_assessments AS (
    INSERT INTO
      assessment_instances
    SELECT
      id,
      TRUE,
      $deadline::timestamptz
    FROM
      inserted_workspaces
    RETURNING
      id
  ),
  inserted_sources AS (
    INSERT INTO
      workspace_exam_grace_sources
    SELECT
      id AS workspace_id,
      1,
      1,
      id AS assessment_instance_id,
      NULL
    FROM
      inserted_assessments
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

-- BLOCK extend_before_arming
UPDATE assessment_instances
SET
  date_limit = date_limit + interval '1 minute'
WHERE
  id = 1;

-- BLOCK register_another_student
INSERT INTO
  pt_enrollments
VALUES
  (1, 2);

INSERT INTO
  pt_reservations
SELECT
  1,
  1,
  date_limit - interval '1 hour',
  date_limit
FROM
  assessment_instances
WHERE
  id = 3;

INSERT INTO
  workspace_exam_grace_sources
VALUES
  (3, 1, 2, 3, 1);

-- BLOCK change_armed_deadlines
UPDATE assessment_instances
SET
  date_limit = date_limit + CASE
    WHEN id = 4 THEN interval '-1 minute'
    ELSE interval '1 minute'
  END
WHERE
  id IN (2, 3, 4);
