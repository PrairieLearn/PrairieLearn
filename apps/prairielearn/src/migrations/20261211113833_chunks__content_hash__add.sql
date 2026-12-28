-- Fingerprint of the source directory for course-level dependency chunks.
ALTER TABLE chunks
ADD COLUMN content_hash text;
