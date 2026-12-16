CREATE TYPE enum_course_agent_subscription_status AS ENUM(
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'unpaid',
  'canceled',
  'paused'
);

CREATE TABLE IF NOT EXISTS course_agent_subscriptions (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users ON UPDATE CASCADE ON DELETE CASCADE,
  stripe_subscription_id text NOT NULL,
  plan_id text NOT NULL,
  status enum_course_agent_subscription_status NOT NULL,
  access_ends_at timestamptz,
  usage_reset_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT course_agent_subscriptions_stripe_subscription_id_key UNIQUE (stripe_subscription_id)
);

CREATE INDEX IF NOT EXISTS course_agent_subscriptions_user_id_idx ON course_agent_subscriptions (user_id);

CREATE UNIQUE INDEX course_agent_subscriptions_live_user_key ON course_agent_subscriptions (user_id)
WHERE
  status NOT IN ('canceled', 'incomplete_expired');
