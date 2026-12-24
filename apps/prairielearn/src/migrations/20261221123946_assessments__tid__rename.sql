-- This should be deployed during downtime.
ALTER TABLE assessments
RENAME COLUMN tid TO short_name;
