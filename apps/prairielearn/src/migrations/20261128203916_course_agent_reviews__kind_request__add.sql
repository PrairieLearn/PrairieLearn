CREATE TYPE enum_course_agent_review_kind AS ENUM('changes', 'data_access');

-- What the review asks the instructor to allow.
ALTER TABLE course_agent_reviews
ADD COLUMN IF NOT EXISTS kind enum_course_agent_review_kind NOT NULL DEFAULT 'changes';

-- The read a data access review asked for. Null for file changes.
ALTER TABLE course_agent_reviews
ADD COLUMN IF NOT EXISTS request jsonb;
