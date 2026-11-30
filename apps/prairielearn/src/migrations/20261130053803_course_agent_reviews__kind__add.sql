CREATE TYPE enum_course_agent_review_kind AS ENUM('changes', 'data_access');

ALTER TABLE course_agent_reviews
ADD COLUMN IF NOT EXISTS kind enum_course_agent_review_kind NOT NULL DEFAULT 'changes';
