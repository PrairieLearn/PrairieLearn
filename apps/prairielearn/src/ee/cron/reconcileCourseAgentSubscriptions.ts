import { config } from '../../lib/config.js';
import { syncStripeCourseAgentSubscription } from '../lib/course-agent/subscriptions.js';
import { selectLiveCourseAgentSubscriptionIds } from '../models/course-agent-subscription.js';

// A missed cancellation must eventually revoke access even if the user never
// visits Settings. Keep these reads sequential to avoid a burst of Stripe calls.
export async function run() {
  if (!config.stripeSecretKey) return;
  const failures: unknown[] = [];
  for (const { stripe_subscription_id } of await selectLiveCourseAgentSubscriptionIds()) {
    try {
      await syncStripeCourseAgentSubscription({ subscriptionId: stripe_subscription_id });
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, 'Could not reconcile Scout subscriptions');
  }
}
