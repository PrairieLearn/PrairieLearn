-- Some development databases already have save UUIDs under the original column name.
ALTER TABLE submissions
ADD COLUMN IF NOT EXISTS grace_save_id uuid;

ALTER TABLE submissions
RENAME COLUMN grace_save_id TO grace_period_save_uuid;
