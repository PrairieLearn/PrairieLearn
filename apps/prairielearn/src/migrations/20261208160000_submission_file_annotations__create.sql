-- The first successful render is kept for every grader and every published grade.
-- A converter upgrade must never move existing marks or change a text selection.
CREATE TABLE submission_file_annotation_renditions (
  id BIGSERIAL PRIMARY KEY,
  submission_id BIGINT NOT NULL REFERENCES submissions (id) ON UPDATE CASCADE ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('docx', 'image', 'html', 'code')),
  source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  pdf BYTEA,
  -- Page geometry and fingerprint for a PDF preview, or inert tokens for a text submission.
  presentation JSONB NOT NULL,
  CONSTRAINT submission_file_annotation_renditions_payload CHECK ((kind IN ('html', 'code')) = (pdf IS NULL)),
  CONSTRAINT submission_file_annotation_renditions_source UNIQUE (submission_id, file_name, kind, source_sha256)
);

CREATE TABLE submission_file_annotations (
  id BIGSERIAL PRIMARY KEY,
  submission_id BIGINT NOT NULL REFERENCES submissions (id) ON UPDATE CASCADE ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf', 'docx', 'image', 'html', 'code')),
  source_sha256 TEXT NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  document JSONB NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by BIGINT NOT NULL REFERENCES users (id) ON UPDATE CASCADE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by BIGINT NOT NULL REFERENCES users (id) ON UPDATE CASCADE,
  CONSTRAINT submission_file_annotations_source UNIQUE (submission_id, file_name, kind, source_sha256)
);

CREATE INDEX submission_file_annotations_created_by_idx ON submission_file_annotations (created_by);

CREATE INDEX submission_file_annotations_updated_by_idx ON submission_file_annotations (updated_by);

-- A grade can deliberately publish an empty set after the last annotation is cleared.
CREATE TABLE submission_file_annotation_publications (
  grading_job_id BIGINT PRIMARY KEY REFERENCES grading_jobs (id) ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE submission_file_annotation_revisions (
  id BIGSERIAL PRIMARY KEY,
  grading_job_id BIGINT NOT NULL REFERENCES submission_file_annotation_publications (grading_job_id) ON UPDATE CASCADE ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf', 'docx', 'image', 'html', 'code')),
  draft_revision INTEGER NOT NULL CHECK (draft_revision > 0),
  document JSONB NOT NULL,
  pdf BYTEA,
  rendition_id BIGINT REFERENCES submission_file_annotation_renditions (id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT submission_file_annotation_revisions_payload CHECK ((pdf IS NULL) <> (rendition_id IS NULL)),
  CONSTRAINT submission_file_annotation_revisions_view UNIQUE (grading_job_id, file_name, kind)
);

CREATE INDEX submission_file_annotation_revisions_rendition_id_idx ON submission_file_annotation_revisions (rendition_id);
