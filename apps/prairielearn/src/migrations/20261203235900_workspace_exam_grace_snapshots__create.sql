CREATE TABLE workspace_exam_grace_snapshots (
  id BIGSERIAL PRIMARY KEY,
  workspace_id BIGINT NOT NULL REFERENCES workspaces (id) ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_version BIGINT NOT NULL,
  deadline TIMESTAMPTZ NOT NULL,
  captured_at TIMESTAMPTZ,
  capture_error TEXT,
  UNIQUE (workspace_id, workspace_version, deadline),
  CHECK (
    captured_at IS NULL
    OR captured_at <= deadline
  )
);

CREATE INDEX workspace_exam_grace_snapshots_pending_idx ON workspace_exam_grace_snapshots (deadline)
WHERE
  captured_at IS NULL
  AND capture_error IS NULL;

CREATE TABLE workspace_exam_grace_sources (
  workspace_id BIGINT NOT NULL REFERENCES workspaces (id) ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_version BIGINT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  assessment_instance_id BIGINT NOT NULL REFERENCES assessment_instances (id) ON UPDATE CASCADE ON DELETE CASCADE,
  reservation_id BIGINT REFERENCES pt_reservations (id) ON UPDATE CASCADE ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, workspace_version, user_id)
);
