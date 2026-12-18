CREATE TABLE manual_grading_drafts (
  submission_id BIGINT PRIMARY KEY REFERENCES submissions (id) ON UPDATE CASCADE ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  base_version TEXT NOT NULL,
  grade JSONB,
  updated_by BIGINT NOT NULL REFERENCES users (id) ON UPDATE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX manual_grading_drafts_updated_by_idx ON manual_grading_drafts (updated_by);

CREATE TABLE manual_grading_publications (
  grading_job_id BIGINT PRIMARY KEY REFERENCES grading_jobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
  grade JSONB NOT NULL
);
