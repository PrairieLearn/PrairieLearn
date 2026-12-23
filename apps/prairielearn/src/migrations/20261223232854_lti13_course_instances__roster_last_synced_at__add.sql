-- When a roster sync from this link was last applied.
ALTER TABLE lti13_course_instances
ADD COLUMN IF NOT EXISTS roster_last_synced_at timestamptz;
