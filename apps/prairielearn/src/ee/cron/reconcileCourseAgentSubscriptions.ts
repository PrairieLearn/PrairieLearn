import { config } from '../../lib/config.js';
import { getStripeClient } from '../lib/billing/stripe.js';
import {
  COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
  syncStripeCourseAgentSubscription,
} from '../lib/course-agent/subscriptions.js';
import { selectLiveCourseAgentSubscriptionIds } from '../models/course-agent-subscription.js';

// A missed cancellation must eventually revoke access even if the user never
// visits Settings. Keep these reads sequential to avoid a burst of Stripe calls.
export async function run() {
  if (!config.stripeSecretKey) return;
  const failures: unknown[] = [];
  const known = await selectLiveCourseAgentSubscriptionIds();
  const ids = new Set(known.map((row) => row.stripe_subscription_id));
  // Refresh known rows first to retire canceled predecessors before importing replacements.
  async function refresh(subscriptionId: string) {
    try {
      await syncStripeCourseAgentSubscription({
        context: { source: 'reconciliation' },
        subscriptionId,
      });
    } catch (err) {
      failures.push(err);
    }
  }
  for (const id of ids) await refresh(id);
  // Recover paid checkouts even when new sales are disabled. Stripe omits
  // canceled subscriptions by default. Sync verifies local customer ownership.
  if (config.courseAgentPlans.length > 1) {
    for await (const sub of getStripeClient().subscriptions.list({ limit: 100 })) {
      if (
        !ids.has(sub.id) &&
        sub.metadata.prairielearn_type === COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE
      ) {
        await refresh(sub.id);
      }
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, 'Could not reconcile Scout subscriptions');
  }
}
