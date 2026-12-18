-- BLOCK select_by_stripe_subscription_id
SELECT
  *
FROM
  course_agent_subscriptions
WHERE
  stripe_subscription_id = $stripe_subscription_id;

-- BLOCK select_live_for_user
SELECT
  *
FROM
  course_agent_subscriptions
WHERE
  user_id = $user_id
  AND status NOT IN ('canceled', 'incomplete_expired');

-- BLOCK select_live_subscription_ids
SELECT
  stripe_subscription_id
FROM
  course_agent_subscriptions
WHERE
  status NOT IN ('canceled', 'incomplete_expired');

-- BLOCK upsert_subscription
INSERT INTO
  course_agent_subscriptions (
    user_id,
    stripe_subscription_id,
    plan_id,
    status,
    access_ends_at,
    usage_reset_at,
    updated_at
  )
VALUES
  (
    $user_id,
    $stripe_subscription_id,
    $plan_id,
    $status,
    $access_ends_at,
    $usage_reset_at,
    now()
  )
ON CONFLICT (stripe_subscription_id) DO UPDATE
SET
  plan_id = EXCLUDED.plan_id,
  status = EXCLUDED.status,
  access_ends_at = EXCLUDED.access_ends_at,
  usage_reset_at = COALESCE(
    EXCLUDED.usage_reset_at,
    course_agent_subscriptions.usage_reset_at
  ),
  updated_at = now()
RETURNING
  *;
