ALTER TABLE enrollments
ADD COLUMN removed_by_roster boolean NOT NULL DEFAULT FALSE;
