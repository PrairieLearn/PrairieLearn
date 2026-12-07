ALTER TABLE assessment_instance_grace_saves
-- Existing rows have NULL in the new column, so there is no data to validate.
-- squawk-ignore adding-foreign-key-constraint
ADD COLUMN IF NOT EXISTS submission_id BIGINT REFERENCES submissions (id) ON UPDATE CASCADE ON DELETE CASCADE;
