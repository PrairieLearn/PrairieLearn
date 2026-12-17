import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type Stripe from 'stripe';

import { cache } from '@prairielearn/cache';
import { HttpStatusError } from '@prairielearn/error';
import { doWithLock } from '@prairielearn/named-locks';
import { runInTransactionAsync } from '@prairielearn/postgres';

import { config } from '../../../lib/config.js';
import {
  type CourseAgentSubscription,
  EnumCourseAgentSubscriptionStatusSchema,
  type User,
} from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectAndLockUser, selectUserById } from '../../../models/user.js';
import {
  isCourseAgentSubscriptionActive,
  selectOptionalCourseAgentSubscriptionByStripeId,
  selectOptionalLiveCourseAgentSubscriptionForUser,
  upsertCourseAgentSubscription,
} from '../../models/course-agent-subscription.js';
import {
  getDefaultPriceForStripeProduct,
  getOrCreateStripeCustomerId,
  getStripeClient,
  selectOptionalUserIdByStripeCustomerId,
} from '../billing/stripe.js';

export const COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE = 'course_agent_subscription';

type CourseAgentPlanConfig = (typeof config.courseAgentPlans)[number];

interface CourseAgentBillingPlanOption {
  id: string;
  name: string;
  unitAmountCents: number;
  interval: string;
}

export interface CourseAgentBillingStatus {
  currentPlanId: string;
  currentPlanName: string;
  subscription: {
    planId: string;
    planName: string;
    status: string;
    currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
    unitAmountCents: number | null;
    interval: string | null;
  } | null;
  plans: CourseAgentBillingPlanOption[];
  canManageSubscription: boolean;
  canUpgrade: boolean;
  canChangePlan: boolean;
  scheduledPlanName: string | null;
  scheduledPlanId: string | null;
  changeVersion: string | null;
}

function courseAgentSubscriptionsConfigured(): boolean {
  return Boolean(isEnterprise() && config.stripeSecretKey && config.courseAgentPlans.length > 1);
}

export async function courseAgentSubscriptionsEnabled({
  institution_id,
  user_id,
}: {
  institution_id: string;
  user_id: string;
}): Promise<boolean> {
  if (!courseAgentSubscriptionsConfigured()) return false;
  return await features.enabled('course-agent-subscriptions', { institution_id, user_id });
}

function findCourseAgentPlanById(planId: string): CourseAgentPlanConfig | null {
  return config.courseAgentPlans.find((plan) => plan.id === planId) ?? null;
}

function findCourseAgentPlanByStripeProductId(
  stripeProductId: string,
): CourseAgentPlanConfig | null {
  return config.courseAgentPlans.find((plan) => plan.stripeProductId === stripeProductId) ?? null;
}

export function getCourseAgentPlan(planId: string | null) {
  return config.courseAgentPlans.find((plan) => plan.id === planId) ?? config.courseAgentPlans[0];
}

/** Keeps return redirects strictly inside PrairieLearn paths. */
export function sanitizeCourseAgentReturnPath(raw: string | undefined): string {
  if (!raw || raw.length > 2048) return '/pl/settings';
  if (!raw.startsWith('/pl/') || raw.startsWith('//') || raw.includes('\\')) {
    return '/pl/settings';
  }
  try {
    const parsed = new URL(raw, 'http://localhost');
    if (parsed.origin !== 'http://localhost' || !parsed.pathname.startsWith('/pl/')) {
      return '/pl/settings';
    }
    parsed.searchParams.delete('scout_upgraded');
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/pl/settings';
  }
}

export function appendScoutUpgradedParam(returnPath: string): string {
  const safePath = sanitizeCourseAgentReturnPath(returnPath);
  const parsed = new URL(safePath, 'http://localhost');
  parsed.searchParams.set('scout_upgraded', '1');
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function getStripeCustomerId(customer: string | Stripe.Customer | Stripe.DeletedCustomer): string {
  return typeof customer === 'string' ? customer : customer.id;
}

function extractSubscriptionItemDetails(subscription: Stripe.Subscription) {
  const item = subscription.items.data.at(0);
  if (!item) return null;
  const price = item.price;
  const productId = typeof price.product === 'string' ? price.product : price.product.id;
  // Newer Stripe API versions place current_period_end on the item; older webhook payloads place it on the subscription.
  const legacyPeriodEnd =
    'current_period_end' in subscription && typeof subscription.current_period_end === 'number'
      ? subscription.current_period_end
      : null;
  const periodEndUnix =
    typeof item.current_period_end === 'number' ? item.current_period_end : legacyPeriodEnd;
  const currentPeriodEnd = periodEndUnix !== null ? new Date(periodEndUnix * 1000) : null;
  return {
    stripeItemId: item.id,
    stripePriceId: price.id,
    stripeProductId: productId,
    currentPeriodEnd,
  };
}

function isCourseAgentStripeSubscription(
  subscription: Stripe.Subscription,
  productId: string,
): boolean {
  return (
    subscription.metadata.prairielearn_type === COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE ||
    findCourseAgentPlanByStripeProductId(productId) !== null
  );
}

async function recoverPaidPlan(subscription: string) {
  const { data } = await getStripeClient().invoices.list({
    subscription,
    status: 'paid',
    limit: 1,
  });
  const invoice = data.at(0);
  if (!invoice?.status_transitions.paid_at) return null;
  for (const line of invoice.lines.data) {
    const productId = line.pricing?.price_details?.product;
    if (!productId || line.amount < 0 || line.parent?.type !== 'subscription_item_details') {
      continue;
    }
    const plan = findCourseAgentPlanByStripeProductId(productId);
    if (plan) return { plan, paidAt: new Date(invoice.status_transitions.paid_at * 1000) };
  }
  return null;
}

// Stripe can deliver old snapshots after newer webhooks or the browser return.
// Read Stripe outside the database transaction. If another sync committed while
// the request was in flight, discard this response and fetch the latest state.
// The cron and checkout callers already hold named locks, so never nest one.
export async function syncStripeCourseAgentSubscription({
  subscriptionId,
  user,
  context,
  agentUserId = null,
}: {
  subscriptionId: string;
  user?: User;
  context: Parameters<typeof upsertCourseAgentSubscription>[0]['context'];
  agentUserId?: string | null;
}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const existingByStripeId =
      await selectOptionalCourseAgentSubscriptionByStripeId(subscriptionId);
    const subscription = await getStripeClient().subscriptions.retrieve(subscriptionId, {
      expand: ['latest_invoice'],
    });
    const itemDetails = extractSubscriptionItemDetails(subscription);
    if (!itemDetails) return null;

    if (
      !existingByStripeId &&
      !isCourseAgentStripeSubscription(subscription, itemDetails.stripeProductId)
    ) {
      return null;
    }

    const customerId = getStripeCustomerId(subscription.customer);
    const resolvedUserId = await selectOptionalUserIdByStripeCustomerId(customerId);
    // Another installation can share the Stripe account and use the same numeric user IDs.
    if (
      !resolvedUserId ||
      (existingByStripeId && existingByStripeId.user_id !== resolvedUserId) ||
      (subscription.metadata.prairielearn_user_id &&
        subscription.metadata.prairielearn_user_id !== resolvedUserId) ||
      (agentUserId && agentUserId !== resolvedUserId) ||
      (user && (user.id !== resolvedUserId || user.stripe_customer_id !== customerId))
    ) {
      if (user) throw new HttpStatusError(400, 'Invalid subscription.');
      return null;
    }
    const matchedPlan = findCourseAgentPlanByStripeProductId(itemDetails.stripeProductId);
    // If we missed the original purchase, the current price may be an unpaid
    // upgrade. Only a paid invoice can establish a previous grant in that case.
    const recovered =
      subscription.status === 'past_due' &&
      (!existingByStripeId ||
        existingByStripeId.plan_id === 'free' ||
        existingByStripeId.plan_id !== matchedPlan?.id)
        ? await recoverPaidPlan(subscription.id)
        : null;
    const saved = await runInTransactionAsync(async () => {
      const owner = await selectAndLockUser(resolvedUserId);
      if (owner.stripe_customer_id !== customerId) {
        throw new HttpStatusError(400, 'Stripe customer does not match the subscription owner.');
      }
      const latest = await selectOptionalCourseAgentSubscriptionByStripeId(subscriptionId);
      if (!isDeepStrictEqual(latest, existingByStripeId)) return null;
      // The price on a past-due invoice can be an attempted upgrade. Keep the last
      // granted tier until payment succeeds, including Free for a first payment.
      const previous = getCourseAgentPlan(existingByStripeId?.plan_id ?? null);
      const confirmed = subscription.status === 'active' || subscription.status === 'trialing';
      if (confirmed && !matchedPlan) {
        throw new Error('Unknown Stripe product for Scout subscription');
      }
      // Delayed payment methods can make the subscription active before funds
      // settle. Never increase access on an open invoice.
      const invoice = subscription.latest_invoice;
      const settled =
        subscription.status === 'trialing' ||
        (invoice && typeof invoice !== 'string' && invoice.status === 'paid');
      const plan =
        confirmed &&
        matchedPlan &&
        (settled || matchedPlan.sessionLimitDollars <= previous.sessionLimitDollars)
          ? matchedPlan
          : recovered && recovered.plan.sessionLimitDollars > previous.sessionLimitDollars
            ? recovered.plan
            : previous;
      const usageResetAt =
        plan.sessionLimitDollars > previous.sessionLimitDollars
          ? (recovered?.paidAt ?? new Date())
          : null;

      return await upsertCourseAgentSubscription({
        existing: latest,
        user_id: resolvedUserId,
        stripe_subscription_id: subscription.id,
        plan_id: plan.id,
        status: EnumCourseAgentSubscriptionStatusSchema.parse(subscription.status),
        access_ends_at: subscription.cancel_at
          ? new Date(subscription.cancel_at * 1000)
          : subscription.cancel_at_period_end
            ? itemDetails.currentPeriodEnd
            : null,
        usage_reset_at: usageResetAt,
        context,
        agent_user_id: agentUserId,
      });
    });
    if (saved) return { saved, remote: subscription };
  }
  throw new Error('Concurrent Scout subscription changes. Retry synchronization.');
}

export async function syncStripeCheckoutSessionForUser({
  user,
  sessionId,
}: {
  user: User;
  sessionId: string;
}): Promise<{ upgraded: boolean; subscription: CourseAgentSubscription | null }> {
  const stripe = getStripeClient();
  const session = await stripe.checkout.sessions.retrieve(sessionId);

  if (
    session.mode !== 'subscription' ||
    session.metadata?.prairielearn_type !== COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE ||
    session.metadata.prairielearn_user_id !== user.id
  ) {
    throw new HttpStatusError(400, 'Invalid checkout session.');
  }

  if (!session.subscription) {
    return { upgraded: false, subscription: null };
  }

  return await syncSubscriptionReturn({
    user,
    subscriptionId:
      typeof session.subscription === 'string' ? session.subscription : session.subscription.id,
  });
}

export async function syncStripeSubscriptionForUser({
  user,
  subscriptionId,
}: {
  user: User;
  subscriptionId: string;
}) {
  // Portal returns always reference a subscription we already manage. Check it
  // before using the query parameter as a lock name or sending it to Stripe.
  const existing = await selectOptionalCourseAgentSubscriptionByStripeId(subscriptionId);
  if (existing?.user_id !== user.id) {
    throw new HttpStatusError(400, 'Invalid subscription.');
  }
  return await syncSubscriptionReturn({ user, subscriptionId });
}

async function syncSubscriptionReturn({
  user,
  subscriptionId,
}: {
  user: User;
  subscriptionId: string;
}): Promise<{ upgraded: boolean; subscription: CourseAgentSubscription | null }> {
  const synced = await syncStripeCourseAgentSubscription({
    subscriptionId,
    user,
    context: { source: 'billing_return' },
    agentUserId: user.id,
  });

  const saved = synced?.saved ?? null;
  return {
    upgraded:
      saved !== null &&
      saved.plan_id !== 'free' &&
      synced?.remote.pending_update == null &&
      getCourseAgentPlan(saved.plan_id).stripeProductId ===
        (synced && extractSubscriptionItemDetails(synced.remote)?.stripeProductId) &&
      saved.status !== 'past_due' &&
      isCourseAgentSubscriptionActive(saved.status),
    subscription: saved,
  };
}

async function getRecurringPriceForProduct(productId: string) {
  return recurringPrice(await getDefaultPriceForStripeProduct(productId));
}

function recurringPrice(price: Stripe.Price) {
  if (
    price.billing_scheme !== 'per_unit' ||
    price.unit_amount == null ||
    price.currency !== 'usd' ||
    price.recurring?.interval !== 'month' ||
    price.recurring.interval_count !== 1
  ) {
    throw new Error(`Invalid recurring USD price ${price.id}`);
  }
  return {
    priceId: price.id,
    unitAmountCents: price.unit_amount,
    interval: price.recurring.interval,
  };
}

async function getAvailableCourseAgentPlans() {
  const plans = config.courseAgentPlans.filter(
    (plan): plan is CourseAgentPlanConfig & { stripeProductId: string } =>
      Boolean(plan.stripeProductId),
  );
  return await Promise.all(
    plans.map(async (plan) => ({
      id: plan.id,
      name: plan.name,
      ...(await getRecurringPriceForProduct(plan.stripeProductId)),
    })),
  );
}

function isTerminal(status: Stripe.Subscription.Status) {
  return status === 'canceled' || status === 'incomplete_expired';
}

async function findStripeScoutSubscription(customer: string) {
  for await (const subscription of getStripeClient().subscriptions.list({ customer })) {
    const item = extractSubscriptionItemDetails(subscription);
    if (
      item &&
      isCourseAgentStripeSubscription(subscription, item.stripeProductId) &&
      !isTerminal(subscription.status)
    ) {
      return subscription;
    }
  }
  return null;
}

// Read the next phase only on billing screens. Chat needs only the current grant.
async function readRenewal(remote: Stripe.Subscription) {
  const schedule = remote.schedule
    ? await getStripeClient().subscriptionSchedules.retrieve(
        typeof remote.schedule === 'string' ? remote.schedule : remote.schedule.id,
        { expand: ['phases.items.price'] },
      )
    : null;
  const next = schedule?.phases.find(
    (phase) => phase.start_date === schedule.current_phase?.end_date,
  );
  const price = next?.items[0]?.price;
  const product = price && typeof price !== 'string' && !price.deleted ? price.product : null;
  const scheduledPlan =
    remote.cancel_at_period_end || remote.cancel_at
      ? config.courseAgentPlans[0]
      : product
        ? findCourseAgentPlanByStripeProductId(typeof product === 'string' ? product : product.id)
        : null;
  // Don't let a confirmation in an older tab overwrite a newer selection or renewal.
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        remote.id,
        remote.status,
        remote.items.data[0].price.id,
        extractSubscriptionItemDetails(remote)?.currentPeriodEnd,
        remote.cancel_at,
        remote.cancel_at_period_end,
        schedule?.id,
        schedule?.end_behavior,
        schedule?.current_phase,
        remote.discounts,
        typeof price === 'string' ? price : price?.id,
      ]),
    )
    .digest('hex');
  return { schedule, scheduledPlan, version };
}

/** Ordinary Scout use only reads the local grant. Billing screens opt into Stripe details. */
export async function getCourseAgentBillingStatus({
  subscription,
  customerId,
  enabled,
  view,
}: {
  subscription: CourseAgentSubscription | null;
  customerId: string | null;
  enabled: boolean;
  view: 'status' | 'details' | 'catalog';
}): Promise<CourseAgentBillingStatus> {
  let remote: Stripe.Subscription | null = null;
  if (view !== 'status' && config.stripeSecretKey) {
    // A return and a webhook can both land on an older instance during rollout.
    const subscriptionId =
      subscription?.stripe_subscription_id ??
      (view === 'details' && customerId && enabled
        ? (await findStripeScoutSubscription(customerId))?.id
        : undefined);
    if (subscriptionId) {
      const synced = await syncStripeCourseAgentSubscription({
        subscriptionId,
        context: { source: 'billing_refresh' },
      });
      if (synced) {
        remote = synced.remote;
        subscription = isTerminal(synced.saved.status) ? null : synced.saved;
      }
    }
  }
  const plans = view === 'catalog' && enabled ? await getAvailableCourseAgentPlans() : [];
  const subscribedPlan = getCourseAgentPlan(subscription?.plan_id ?? null);
  const plan =
    subscription &&
    isCourseAgentSubscriptionActive(subscription.status) &&
    (!subscription.access_ends_at || subscription.access_ends_at.getTime() > Date.now())
      ? subscribedPlan
      : getCourseAgentPlan(null);
  const renewal = remote ? await readRenewal(remote) : null;
  const periodEnd = remote ? extractSubscriptionItemDetails(remote)?.currentPeriodEnd : null;
  const price = remote?.items.data.at(0)?.price;
  const paymentIssue =
    subscription && subscription.status !== 'active' && subscription.status !== 'trialing';
  const changesAllowed =
    (enabled || (Boolean(subscription) && !subscription?.access_ends_at)) &&
    !paymentIssue &&
    !remote?.pending_update &&
    (!remote ||
      extractSubscriptionItemDetails(remote)?.stripeProductId === subscribedPlan.stripeProductId) &&
    (!remote?.schedule ||
      Boolean(renewal?.scheduledPlan) ||
      renewal?.schedule?.end_behavior === 'release');
  return {
    currentPlanId: plan.id,
    currentPlanName: plan.name,
    subscription: subscription
      ? {
          planId: subscribedPlan.id,
          planName: subscribedPlan.name,
          status: subscription.status,
          currentPeriodEnd: paymentIssue
            ? null
            : remote?.cancel_at
              ? new Date(remote.cancel_at * 1000)
              : (periodEnd ?? null),
          cancelAtPeriodEnd: Boolean(remote?.cancel_at_period_end || remote?.cancel_at),
          unitAmountCents: paymentIssue ? null : (price?.unit_amount ?? null),
          interval:
            paymentIssue || !price?.recurring
              ? null
              : price.recurring.interval_count === 1
                ? price.recurring.interval
                : `${price.recurring.interval_count} ${price.recurring.interval}s`,
        }
      : null,
    plans,
    scheduledPlanName: renewal?.scheduledPlan?.name ?? null,
    scheduledPlanId: renewal?.scheduledPlan?.id ?? null,
    changeVersion: renewal?.version ?? null,
    canChangePlan: changesAllowed,
    canManageSubscription: Boolean(config.stripeSecretKey && subscription),
    canUpgrade:
      enabled &&
      changesAllowed &&
      !subscription?.access_ends_at &&
      config.courseAgentPlans.some((p) => p.sessionLimitDollars > plan.sessionLimitDollars),
  };
}

export async function createCourseAgentCheckoutSession({
  user,
  planId,
  host,
  returnPath,
}: {
  user: User;
  planId: string;
  host: string;
  returnPath?: string;
}): Promise<{ url: string }> {
  const plan = findCourseAgentPlanById(planId);
  if (!plan?.stripeProductId) {
    throw new HttpStatusError(400, 'Unknown Scout plan.');
  }

  const productId = plan.stripeProductId;
  const result = await doWithLock(`scout:checkout:${user.id}`, { timeout: 10000 }, async () => {
    const existing = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
    if (existing && !isCourseAgentSubscriptionActive(existing.status)) {
      // Release the unique slot before starting a replacement Checkout.
      const synced = await syncStripeCourseAgentSubscription({
        context: { source: 'checkout_preflight' },
        subscriptionId: existing.stripe_subscription_id,
      });
      if (!synced || !isTerminal(synced.saved.status)) {
        throw new HttpStatusError(400, 'Manage your existing Scout subscription in Settings.');
      }
    } else if (existing) {
      return null;
    }

    const [customerId, price] = await Promise.all([
      getOrCreateStripeCustomerId(user.id, { name: user.name }),
      getRecurringPriceForProduct(productId),
    ]);
    const safeReturnPath = sanitizeCourseAgentReturnPath(returnPath);
    const metadata = {
      prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
      prairielearn_user_id: user.id,
      prairielearn_plan_id: plan.id,
      prairielearn_price_id: price.priceId,
    };

    const stripe = getStripeClient();
    let reusableUrl: string | null = null;
    // Close earlier Scout checkouts before checking subscriptions. If the customer
    // completed one while we were expiring it, Stripe rejects the expiration.
    for await (const pending of stripe.checkout.sessions.list({
      customer: customerId,
      status: 'open',
    })) {
      if (pending.metadata?.prairielearn_type !== COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE) continue;
      if (
        !reusableUrl &&
        pending.metadata.prairielearn_price_id === price.priceId &&
        pending.cancel_url === host + safeReturnPath &&
        pending.url
      ) {
        reusableUrl = pending.url;
        continue;
      }
      await stripe.checkout.sessions.expire(pending.id);
    }
    // Checkout may have completed before either the webhook or the return route ran.
    const missing = await findStripeScoutSubscription(customerId);
    if (missing) {
      await syncStripeCourseAgentSubscription({
        subscriptionId: missing.id,
        context: { source: 'checkout_preflight' },
      });
      throw new HttpStatusError(
        400,
        'You already have a Scout subscription. Refresh your settings to manage it.',
      );
    }
    if (reusableUrl) return { url: reusableUrl };
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      customer_update: {
        name: 'auto',
        address: 'auto',
      },
      mode: 'subscription',
      line_items: [{ price: price.priceId, quantity: 1 }],
      allow_promotion_codes: true,
      metadata,
      subscription_data: { metadata },
      success_url: `${host}/pl/course_agent/billing/return?session_id={CHECKOUT_SESSION_ID}&return_to=${encodeURIComponent(safeReturnPath)}`,
      cancel_url: `${host}${safeReturnPath}`,
    });

    if (!session.url) {
      throw new Error('Stripe checkout session did not return a URL.');
    }

    return { url: session.url };
  });
  return (
    result ??
    (await createCourseAgentPortalSession({ user, host, returnPath, targetPlanId: plan.id }))
  );
}

async function getOrCreateCourseAgentPortalConfigurationId(
  allowedUpdateProducts?: { productId: string; priceId: string }[],
): Promise<string> {
  const productPrices = new Map<string, Set<string>>();
  for (const entry of allowedUpdateProducts ?? []) {
    const prices = productPrices.get(entry.productId) ?? new Set<string>();
    prices.add(entry.priceId);
    productPrices.set(entry.productId, prices);
  }

  const products = Array.from(productPrices.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([product, prices]) => ({
      product,
      prices: Array.from(prices).sort(),
    }));
  // Keep Stripe's saved immediate-only configurations out of the lookup.
  const plansKey = products.length
    ? 'scheduled:' + products.map((p) => `${p.product}:${p.prices.join('|')}`).join(',')
    : 'manage_only';
  const cacheKey = `v3:stripe:course_agent_portal_config:${plansKey}`;

  const cached = await cache.get<string>(cacheKey);
  if (cached) return cached;

  const stripe = getStripeClient();
  const existing = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const matched = existing.data.find(
    (entry) =>
      entry.metadata?.prairielearn_type === COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE &&
      entry.metadata.prairielearn_plans_key === plansKey,
  );
  if (matched) {
    cache.set(cacheKey, matched.id, 1000 * 60 * 60);
    return matched.id;
  }

  const created = await stripe.billingPortal.configurations.create({
    business_profile: {
      headline: 'Manage your Scout subscription',
    },
    features: {
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: {
        enabled: true,
        mode: 'at_period_end',
      },
      subscription_update:
        products.length > 0
          ? {
              enabled: true,
              default_allowed_updates: ['price'],
              proration_behavior: 'always_invoice',
              schedule_at_period_end: { conditions: [{ type: 'decreasing_item_amount' }] },
              products,
            }
          : { enabled: false },
    },
    metadata: {
      prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
      prairielearn_plans_key: plansKey,
    },
  });
  cache.set(cacheKey, created.id, 1000 * 60 * 60);
  return created.id;
}

export async function createCourseAgentPortalSession({
  user,
  host,
  returnPath,
  targetPlanId,
}: {
  user: User;
  host: string;
  returnPath?: string;
  targetPlanId?: string;
}): Promise<{ url: string }> {
  const safeReturnPath = sanitizeCourseAgentReturnPath(returnPath);
  const fullReturnUrl = `${host}${safeReturnPath}`;

  const [freshUser, activeSub] = await Promise.all([
    selectUserById(user.id),
    selectOptionalLiveCourseAgentSubscriptionForUser(user.id),
  ]);

  if (!freshUser.stripe_customer_id) {
    throw new HttpStatusError(400, 'No billing account found for this user.');
  }

  if (!activeSub && targetPlanId) {
    throw new HttpStatusError(
      400,
      'Refresh the page to check your subscription and available upgrades.',
    );
  }
  if (!config.stripeSecretKey || !activeSub) {
    throw new HttpStatusError(403, 'No Scout subscription to manage.');
  }
  const stripe = getStripeClient();

  if (targetPlanId) {
    if (!['active', 'trialing'].includes(activeSub.status)) {
      throw new HttpStatusError(
        400,
        'Refresh the page to check your subscription and available upgrades.',
      );
    }
    const targetPlan = findCourseAgentPlanById(targetPlanId);
    if (!targetPlan?.stripeProductId) {
      throw new HttpStatusError(400, 'Unknown Scout plan.');
    }
    const currentPlan = getCourseAgentPlan(activeSub.plan_id);
    if (targetPlan.id === currentPlan.id) {
      throw new HttpStatusError(400, 'This is already your Scout plan.');
    }
    const downgrade = targetPlan.sessionLimitDollars < currentPlan.sessionLimitDollars;
    const [stripeSub, targetPrice] = await Promise.all([
      stripe.subscriptions.retrieve(activeSub.stripe_subscription_id),
      getRecurringPriceForProduct(targetPlan.stripeProductId),
    ]);
    const item = stripeSub.items.data.at(0);
    if (!item) {
      throw new Error(`Stripe subscription ${activeSub.stripe_subscription_id} has no items.`);
    }
    const productId =
      typeof item.price.product === 'string' ? item.price.product : item.price.product.id;
    if (
      stripeSub.pending_update ||
      stripeSub.items.data.length !== 1 ||
      stripeSub.cancel_at ||
      stripeSub.cancel_at_period_end ||
      productId !== currentPlan.stripeProductId ||
      stripeSub.status !== activeSub.status ||
      getStripeCustomerId(stripeSub.customer) !== freshUser.stripe_customer_id
    ) {
      throw new HttpStatusError(
        400,
        'Your subscription changed. Refresh your settings before upgrading.',
      );
    }
    if (stripeSub.schedule) {
      // After a downgrade takes effect Stripe can retain the final phase for
      // another month. It has no future changes, but blocks portal upgrades.
      await doWithLock(`scout:renewal:${user.id}`, { timeout: 10000 }, async () => {
        const { schedule } = await readRenewal(stripeSub);
        if (
          schedule?.status !== 'active' ||
          schedule.subscription !== stripeSub.id ||
          schedule.end_behavior !== 'release' ||
          !schedule.current_phase ||
          schedule.phases.at(-1)?.start_date !== schedule.current_phase.start_date ||
          schedule.current_phase.end_date !== item.current_period_end ||
          schedule.phases.at(-1)?.items.length !== 1
        ) {
          throw new HttpStatusError(400, 'Refresh your settings to review your scheduled plan.');
        }
        await stripe.subscriptionSchedules.release(schedule.id);
      });
    }
    // Stripe schedules by amount, so a grandfathered price must still agree with the tier order.
    const currentPrice = recurringPrice(item.price);
    if (
      downgrade
        ? targetPrice.unitAmountCents >= currentPrice.unitAmountCents
        : targetPrice.unitAmountCents <= currentPrice.unitAmountCents
    ) {
      throw new HttpStatusError(400, 'This plan change is unavailable at your current price.');
    }
    const configurationId = await getOrCreateCourseAgentPortalConfigurationId([
      { productId, priceId: item.price.id },
      { productId: targetPlan.stripeProductId, priceId: targetPrice.priceId },
    ]);
    const syncReturnUrl = `${host}/pl/course_agent/billing/return?subscription_id=${encodeURIComponent(activeSub.stripe_subscription_id)}&return_to=${encodeURIComponent(safeReturnPath)}`;
    const session = await stripe.billingPortal.sessions.create({
      customer: freshUser.stripe_customer_id,
      configuration: configurationId,
      return_url: fullReturnUrl,
      flow_data: {
        type: 'subscription_update_confirm',
        subscription_update_confirm: {
          subscription: activeSub.stripe_subscription_id,
          items: [{ id: item.id, price: targetPrice.priceId, quantity: 1 }],
        },
        after_completion: {
          type: 'redirect',
          redirect: { return_url: downgrade ? syncReturnUrl + '&manage=1' : syncReturnUrl },
        },
      },
    });
    return { url: session.url };
  }

  // Refresh scheduled cancellations and reversals even if the webhook is delayed.
  const manageReturnUrl = `${host}/pl/course_agent/billing/return?subscription_id=${encodeURIComponent(activeSub.stripe_subscription_id)}&manage=1&return_to=${encodeURIComponent(safeReturnPath)}`;
  // Plan changes start in the Scout picker, where we can show the current selection.
  const configurationId = await getOrCreateCourseAgentPortalConfigurationId();
  const session = await stripe.billingPortal.sessions.create({
    customer: freshUser.stripe_customer_id,
    configuration: configurationId,
    return_url: manageReturnUrl,
  });
  return { url: session.url };
}

// Stripe's portal can start a downgrade but cannot replace a pending one. Only
// edit the next renewal here. Stripe still handles all immediate purchases.
export async function changeScoutRenewal({
  user,
  targetPlanId,
  version,
  amount,
}: {
  user: User;
  targetPlanId: string;
  version: string;
  amount: number;
}) {
  const stripe = getStripeClient();
  const conflict = () =>
    new HttpStatusError(400, 'Your subscription changed. Reopen the plan picker to review it.');
  const subscriptionId = await doWithLock(
    `scout:renewal:${user.id}`,
    { timeout: 10000 },
    async () => {
      const local = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
      if (!local) throw conflict();
      const remote = await stripe.subscriptions.retrieve(local.stripe_subscription_id);
      const item = remote.items.data[0];
      const current = findCourseAgentPlanById(local.plan_id);
      const target = findCourseAgentPlanById(targetPlanId);
      const details = extractSubscriptionItemDetails(remote);
      if (
        !current ||
        !target ||
        !details?.currentPeriodEnd ||
        details.currentPeriodEnd.getTime() <= Date.now() ||
        remote.items.data.length !== 1 ||
        (item.quantity ?? 1) !== 1 ||
        (remote.status !== 'active' && remote.status !== 'trialing') ||
        remote.pending_update ||
        remote.status !== local.status ||
        current.stripeProductId !== details.stripeProductId ||
        !user.stripe_customer_id ||
        getStripeCustomerId(remote.customer) !== user.stripe_customer_id ||
        (remote.metadata.prairielearn_user_id &&
          remote.metadata.prairielearn_user_id !== user.id) ||
        target.sessionLimitDollars > current.sessionLimitDollars ||
        (remote.cancel_at && remote.cancel_at * 1000 !== details.currentPeriodEnd.getTime())
      ) {
        throw conflict();
      }

      const renewal = await readRenewal(remote);
      const next = renewal.scheduledPlan ?? current;
      if (renewal.version !== version || next.id === target.id) throw conflict();
      let schedule = renewal.schedule;
      const periodEnd = details.currentPeriodEnd.getTime() / 1000;
      if (
        schedule &&
        (schedule.status !== 'active' ||
          schedule.subscription !== remote.id ||
          schedule.current_phase?.end_date !== periodEnd ||
          schedule.phases.filter((phase) => phase.start_date >= periodEnd).length > 1 ||
          (!renewal.scheduledPlan &&
            schedule.phases.some((phase) => phase.start_date >= periodEnd)))
      ) {
        throw conflict();
      }

      if (target.id === current.id) {
        if (amount !== item.price.unit_amount) throw conflict();
        if (schedule) await stripe.subscriptionSchedules.release(schedule.id);
        else await stripe.subscriptions.update(remote.id, { cancel_at_period_end: false });
      } else if (!schedule && target.id === 'free') {
        await stripe.subscriptions.update(remote.id, { cancel_at_period_end: true });
      } else {
        const price = target.stripeProductId
          ? await getRecurringPriceForProduct(target.stripeProductId)
          : null;
        if (
          price &&
          (price.unitAmountCents !== amount ||
            price.unitAmountCents >= recurringPrice(item.price).unitAmountCents)
        ) {
          throw conflict();
        }

        // Migrating an existing cancellation preserves its cutoff. Never undo
        // cancellation first: failure of the second call must not restart billing.
        if (!schedule) {
          if (!remote.cancel_at_period_end) throw conflict();
          schedule = await stripe.subscriptionSchedules.create({ from_subscription: remote.id });
          if (schedule.end_behavior !== 'cancel') throw conflict();
        }
        const phase = schedule.current_phase;
        const active = schedule.phases.find((p) => p.start_date === phase?.start_date);
        if (
          !phase ||
          phase.end_date !== periodEnd ||
          !active ||
          active.items.length !== 1 ||
          active.add_invoice_items.length ||
          active.items[0].discounts.length ||
          active.items[0].tax_rates?.length ||
          active.default_tax_rates?.length ||
          active.automatic_tax?.enabled ||
          active.trial_end ||
          active.default_payment_method ||
          active.transfer_data ||
          active.application_fee_percent ||
          active.on_behalf_of ||
          active.billing_thresholds
        ) {
          throw conflict();
        }
        // Reuse existing discounts so a schedule edit cannot restart a coupon's duration.
        const discounts = remote.discounts.map((d) => ({
          discount: typeof d === 'string' ? d : d.id,
        }));
        if (active.discounts.length && !discounts.length) throw conflict();
        await stripe.subscriptionSchedules.update(schedule.id, {
          end_behavior: price ? 'release' : 'cancel',
          proration_behavior: 'none',
          phases: [
            {
              start_date: phase.start_date,
              end_date: periodEnd,
              discounts,
              items: [{ price: item.price.id, quantity: 1 }],
            },
            ...(price ? [{ discounts, items: [{ price: price.priceId, quantity: 1 }] }] : []),
          ],
        });
      }
      return remote.id;
    },
  );
  const synced = await syncStripeCourseAgentSubscription({
    subscriptionId,
    user,
    agentUserId: user.id,
    context: { source: 'plan_change' },
  });
  if (!synced) throw conflict();
  const renewal = await readRenewal(synced.remote);
  if ((renewal.scheduledPlan?.id ?? synced.saved.plan_id) !== targetPlanId) throw conflict();
}
