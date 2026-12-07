-- BLOCK select_course_agent_review
SELECT
  *
FROM
  course_agent_reviews
WHERE
  course_agent_conversation_id = $course_agent_conversation_id
  AND agent_review_id = $agent_review_id;
