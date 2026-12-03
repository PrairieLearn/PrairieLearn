-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);

-- BLOCK backdate_review
UPDATE course_agent_reviews
SET
  created_at = created_at - interval '2 hours'
WHERE
  agent_review_id = $agent_review_id;
