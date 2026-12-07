-- Whether PrairieLearn approved the review for the conversation's owner under auto-approve.
ALTER TABLE course_agent_reviews
ADD COLUMN IF NOT EXISTS auto_approved boolean NOT NULL DEFAULT false;
