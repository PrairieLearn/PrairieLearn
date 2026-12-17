import { loadSqlEquiv, queryOptionalRow, queryRow, queryRows } from '@prairielearn/postgres';

import { type CourseAgentSubscription, CourseAgentSubscriptionSchema } from '../../lib/db-types.js';
import { insertAuditEvent } from '../../models/audit-event.js';

const sql = loadSqlEquiv(import.meta.url);

export const ACTIVE_COURSE_AGENT_SUBSCRIPTION_STATUSES = [
  'active',
  'trialing',
  'past_due',
] as const;

export function isCourseAgentSubscriptionActive(status: string): boolean {
  return (ACTIVE_COURSE_AGENT_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
}

export async function selectOptionalCourseAgentSubscriptionByStripeId(
  stripe_subscription_id: string,
): Promise<CourseAgentSubscription | null> {
  return await queryOptionalRow(
    sql.select_by_stripe_subscription_id,
    { stripe_subscription_id },
    CourseAgentSubscriptionSchema,
  );
}

export async function selectLiveCourseAgentSubscriptionIds() {
  return await queryRows(
    sql.select_live_subscription_ids,
    {},
    CourseAgentSubscriptionSchema.pick({ stripe_subscription_id: true }),
  );
}

export async function selectOptionalLiveCourseAgentSubscriptionForUser(
  user_id: string,
): Promise<CourseAgentSubscription | null> {
  return await queryOptionalRow(
    sql.select_live_for_user,
    { user_id },
    CourseAgentSubscriptionSchema,
  );
}

/**
 * Inserts or updates a Stripe subscription row and writes a matching audit event.
 * Callers should run this inside a transaction after locking the user row.
 */
export async function upsertCourseAgentSubscription({
  existing,
  user_id,
  stripe_subscription_id,
  plan_id,
  status,
  access_ends_at,
  usage_reset_at,
  context,
  agent_user_id = null,
}: {
  user_id: string;
  existing: CourseAgentSubscription | null;
  stripe_subscription_id: string;
  plan_id: string;
  status: CourseAgentSubscription['status'];
  access_ends_at: Date | null;
  usage_reset_at: Date | null;
  context: {
    source:
      | 'stripe_webhook'
      | 'billing_return'
      | 'billing_refresh'
      | 'reconciliation'
      | 'checkout_preflight'
      | 'plan_change';
    stripe_event_id?: string;
    stripe_event_type?: string;
  };
  agent_user_id?: string | null;
}): Promise<CourseAgentSubscription> {
  if (
    existing?.plan_id === plan_id &&
    existing.status === status &&
    existing.access_ends_at?.getTime() === access_ends_at?.getTime() &&
    !usage_reset_at
  ) {
    return existing;
  }

  const saved = await queryRow(
    sql.upsert_subscription,
    {
      user_id,
      stripe_subscription_id,
      plan_id,
      status,
      access_ends_at,
      usage_reset_at,
    },
    CourseAgentSubscriptionSchema,
  );

  await insertAuditEvent({
    tableName: 'course_agent_subscriptions',
    action: existing ? 'update' : 'insert',
    actionDetail: existing ? 'stripe_sync' : undefined,
    rowId: saved.id,
    subjectUserId: user_id,
    agentUserId: agent_user_id,
    agentAuthnUserId: agent_user_id,
    oldRow: existing,
    newRow: saved,
    context,
  });

  return saved;
}
