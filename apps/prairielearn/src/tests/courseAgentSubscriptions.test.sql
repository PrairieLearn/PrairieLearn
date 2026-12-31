-- BLOCK set_stripe_customer
UPDATE users
SET
  stripe_customer_id = $cid
WHERE
  id = $uid;

-- BLOCK subscription_audit_events
SELECT
  *
FROM
  audit_events
WHERE
  table_name = 'course_agent_subscriptions'
  AND subject_user_id = $user_id;
