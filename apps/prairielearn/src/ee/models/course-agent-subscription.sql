-- BLOCK select_by_stripe_subscription_id
SELECT
  *
FROM
  course_agent_subscriptions
WHERE
  stripe_subscription_id = $stripe_subscription_id;

-- BLOCK select_active_for_user
SELECT
  *
FROM
  course_agent_subscriptions
WHERE
  user_id = $user_id
  AND status = ANY ($active_statuses::text[])
ORDER BY
  updated_at DESC,
  id DESC
LIMIT
  1;

-- BLOCK upsert_subscription
INSERT INTO
  course_agent_subscriptions (
    user_id,
    stripe_subscription_id,
    stripe_product_id,
    stripe_price_id,
    plan_id,
    status,
    current_period_end,
    cancel_at_period_end,
    usage_reset_at,
    updated_at
  )
VALUES
  (
    $user_id,
    $stripe_subscription_id,
    $stripe_product_id,
    $stripe_price_id,
    $plan_id,
    $status,
    $current_period_end,
    $cancel_at_period_end,
    $usage_reset_at,
    now()
  )
ON CONFLICT (stripe_subscription_id) DO UPDATE
SET
  stripe_product_id = EXCLUDED.stripe_product_id,
  stripe_price_id = EXCLUDED.stripe_price_id,
  plan_id = EXCLUDED.plan_id,
  status = EXCLUDED.status,
  current_period_end = EXCLUDED.current_period_end,
  cancel_at_period_end = EXCLUDED.cancel_at_period_end,
  usage_reset_at = COALESCE(
    EXCLUDED.usage_reset_at,
    course_agent_subscriptions.usage_reset_at
  ),
  updated_at = now()
RETURNING
  *;
