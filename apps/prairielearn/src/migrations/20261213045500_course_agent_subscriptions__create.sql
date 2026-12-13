CREATE TABLE IF NOT EXISTS course_agent_subscriptions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users ON UPDATE CASCADE ON DELETE CASCADE,
  stripe_subscription_id text NOT NULL,
  stripe_product_id text NOT NULL,
  stripe_price_id text NOT NULL,
  plan_id text NOT NULL,
  status text NOT NULL,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  usage_reset_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT course_agent_subscriptions_stripe_subscription_id_key UNIQUE (stripe_subscription_id)
);

CREATE INDEX IF NOT EXISTS course_agent_subscriptions_user_id_idx ON course_agent_subscriptions (user_id);

CREATE TABLE IF NOT EXISTS course_agent_limit_overrides (
  user_id bigint PRIMARY KEY REFERENCES users ON UPDATE CASCADE ON DELETE CASCADE,
  multiplier double precision NOT NULL CHECK (multiplier > 0),
  reason text NOT NULL DEFAULT '',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
