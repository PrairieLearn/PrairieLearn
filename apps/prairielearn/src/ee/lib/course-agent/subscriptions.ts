import type Stripe from 'stripe';

import { cache } from '@prairielearn/cache';
import { HttpStatusError } from '@prairielearn/error';
import { doWithLock } from '@prairielearn/named-locks';
import { runInTransactionAsync } from '@prairielearn/postgres';

import { config } from '../../../lib/config.js';
import type {
  CourseAgentLimitOverride,
  CourseAgentSubscription,
  User,
} from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import { isEnterprise } from '../../../lib/license.js';
import { selectAndLockUser, selectUserById } from '../../../models/user.js';
import { selectOptionalActiveCourseAgentLimitOverride } from '../../models/course-agent-limit-override.js';
import {
  isCourseAgentSubscriptionActive,
  selectOptionalActiveCourseAgentSubscriptionForUser,
  selectOptionalCourseAgentSubscriptionByStripeId,
  upsertCourseAgentSubscription,
} from '../../models/course-agent-subscription.js';
import {
  getDefaultPriceForStripeProduct,
  getOrCreateStripeCustomerId,
  getStripeClient,
  selectOptionalUserIdByStripeCustomerId,
} from '../billing/stripe.js';

export const COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE = 'course_agent_subscription';
const FREE_COURSE_AGENT_PLAN_ID = 'free';

export type CourseAgentPlanConfig = (typeof config.courseAgentPlans)[number];

interface CourseAgentBillingPlanOption {
  id: string;
  name: string;
  multiplier: number;
  highlight: boolean;
  unitAmountCents: number;
  interval: string;
}

export interface CourseAgentBillingStatus {
  currentPlanId: string;
  currentPlanName: string;
  currentMultiplier: number;
  hasOverride: boolean;
  subscription: {
    planId: string;
    planName: string;
    multiplier: number;
    status: string;
    currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
    unitAmountCents: number | null;
    interval: string | null;
  } | null;
  plans: CourseAgentBillingPlanOption[];
  canManageSubscription: boolean;
  canUpgrade: boolean;
}

export function courseAgentSubscriptionsConfigured(): boolean {
  return Boolean(isEnterprise() && config.stripeSecretKey && config.courseAgentPlans.length > 0);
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

function resolveSubscriptionPlan(
  subscription: Pick<CourseAgentSubscription, 'stripe_product_id' | 'plan_id'>,
): CourseAgentPlanConfig | null {
  return (
    findCourseAgentPlanByStripeProductId(subscription.stripe_product_id) ??
    findCourseAgentPlanById(subscription.plan_id)
  );
}

function getPlanDollarLimits(plan: CourseAgentPlanConfig | null) {
  if (!plan) {
    return {
      multiplier: 1,
      sessionLimitDollars: config.courseAgentSessionLimitDollars,
      weeklyLimitDollars: config.courseAgentWeeklyLimitDollars,
    };
  }
  return {
    multiplier: plan.multiplier,
    sessionLimitDollars:
      plan.sessionLimitDollars ?? config.courseAgentSessionLimitDollars * plan.multiplier,
    weeklyLimitDollars:
      plan.weeklyLimitDollars ?? config.courseAgentWeeklyLimitDollars * plan.multiplier,
  };
}

export async function resolveUserCourseAgentLimits(
  user_id: string,
  now = new Date(Date.now()),
): Promise<{
  sessionLimitDollars: number;
  weeklyLimitDollars: number;
  multiplier: number;
  usageResetAt: Date | null;
  subscription: CourseAgentSubscription | null;
  plan: CourseAgentPlanConfig | null;
  override: CourseAgentLimitOverride | null;
}> {
  const [subscription, override] = await Promise.all([
    selectOptionalActiveCourseAgentSubscriptionForUser(user_id),
    selectOptionalActiveCourseAgentLimitOverride(user_id, now),
  ]);
  const plan = subscription ? resolveSubscriptionPlan(subscription) : null;
  const subLimits = getPlanDollarLimits(plan);

  const multiplier = override
    ? Math.max(subLimits.multiplier, override.multiplier)
    : subLimits.multiplier;
  const sessionLimitDollars = override
    ? Math.max(
        subLimits.sessionLimitDollars,
        config.courseAgentSessionLimitDollars * override.multiplier,
      )
    : subLimits.sessionLimitDollars;
  const weeklyLimitDollars = override
    ? Math.max(
        subLimits.weeklyLimitDollars,
        config.courseAgentWeeklyLimitDollars * override.multiplier,
      )
    : subLimits.weeklyLimitDollars;

  return {
    sessionLimitDollars,
    weeklyLimitDollars,
    multiplier,
    usageResetAt: subscription?.usage_reset_at ?? null,
    subscription,
    plan,
    override,
  };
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

// Stripe can deliver old snapshots after newer webhooks or the browser return.
// Serialize the read as well as the write so a slower request cannot undo a newer one.
export async function syncStripeCourseAgentSubscription({
  subscriptionId,
  user,
  agentUserId = null,
}: {
  subscriptionId: string;
  user?: User;
  agentUserId?: string | null;
}): Promise<CourseAgentSubscription | null> {
  return await doWithLock(`scout:subscription:${subscriptionId}`, { timeout: 10000 }, async () => {
    const subscription = await getStripeClient().subscriptions.retrieve(subscriptionId);
    const itemDetails = extractSubscriptionItemDetails(subscription);
    if (!itemDetails) return null;

    const existingByStripeId = await selectOptionalCourseAgentSubscriptionByStripeId(
      subscription.id,
    );
    if (
      !existingByStripeId &&
      !isCourseAgentStripeSubscription(subscription, itemDetails.stripeProductId)
    ) {
      return null;
    }

    const customerId = getStripeCustomerId(subscription.customer);
    const resolvedUserId =
      existingByStripeId?.user_id ||
      subscription.metadata.prairielearn_user_id ||
      (await selectOptionalUserIdByStripeCustomerId(customerId));
    if (user && (resolvedUserId !== user.id || customerId !== user.stripe_customer_id)) {
      throw new HttpStatusError(400, 'Invalid subscription.');
    }
    if (!resolvedUserId) return null;

    const matchedPlan = findCourseAgentPlanByStripeProductId(itemDetails.stripeProductId);
    const planId = matchedPlan?.id ?? existingByStripeId?.plan_id ?? itemDetails.stripeProductId;

    return await runInTransactionAsync(async () => {
      await selectAndLockUser(resolvedUserId);

      const previousActive =
        await selectOptionalActiveCourseAgentSubscriptionForUser(resolvedUserId);
      const previousMultiplier = previousActive
        ? (resolveSubscriptionPlan(previousActive)?.multiplier ?? 1)
        : 1;
      const isActive = isCourseAgentSubscriptionActive(subscription.status);
      const nextMultiplier = isActive ? (matchedPlan?.multiplier ?? 1) : 1;

      // Reset current window usage only on a strict tier increase.
      const usageResetAt = isActive && nextMultiplier > previousMultiplier ? new Date() : null;

      // Stripe Billing Portal cancels at period end by setting cancel_at while leaving cancel_at_period_end false.
      const cancelAtUnix =
        typeof subscription.cancel_at === 'number' ? subscription.cancel_at : null;
      const cancelAtPeriodEnd = subscription.cancel_at_period_end || cancelAtUnix !== null;
      const effectivePeriodEnd =
        cancelAtUnix !== null ? new Date(cancelAtUnix * 1000) : itemDetails.currentPeriodEnd;

      return await upsertCourseAgentSubscription({
        user_id: resolvedUserId,
        stripe_subscription_id: subscription.id,
        stripe_product_id: itemDetails.stripeProductId,
        stripe_price_id: itemDetails.stripePriceId,
        plan_id: planId,
        status: subscription.status,
        current_period_end: effectivePeriodEnd,
        cancel_at_period_end: cancelAtPeriodEnd,
        usage_reset_at: usageResetAt,
        agent_user_id: agentUserId,
      });
    });
  });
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
  const saved = await syncStripeCourseAgentSubscription({
    subscriptionId,
    user,
    agentUserId: user.id,
  });

  return {
    upgraded: saved !== null && isCourseAgentSubscriptionActive(saved.status),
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
    !price.recurring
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
  if (!courseAgentSubscriptionsConfigured()) return [];
  return await Promise.all(
    config.courseAgentPlans.map(async (plan) => {
      const price = await getRecurringPriceForProduct(plan.stripeProductId);
      return {
        id: plan.id,
        name: plan.name,
        multiplier: plan.multiplier,
        highlight: plan.highlight,
        ...price,
      };
    }),
  );
}

export async function getCourseAgentBillingStatus(
  user_id: string,
): Promise<CourseAgentBillingStatus> {
  const [resolved, plans, user] = await Promise.all([
    resolveUserCourseAgentLimits(user_id),
    getAvailableCourseAgentPlans(),
    selectUserById(user_id),
  ]);

  const activePlan = resolved.plan;
  // Existing subscriptions keep their Stripe price when the catalog is repriced.
  const priceId = resolved.subscription?.stripe_price_id;
  const subscriptionPrice =
    priceId && config.stripeSecretKey
      ? (plans.find((plan) => plan.priceId === priceId) ??
        recurringPrice(await getStripeClient().prices.retrieve(priceId)))
      : null;
  const currentPlanId = activePlan?.id ?? FREE_COURSE_AGENT_PLAN_ID;
  const currentPlanName = activePlan?.name ?? 'Free';
  const subMultiplier = activePlan?.multiplier ?? 1;
  const hasHigherPlan = plans.some((plan) => plan.multiplier > subMultiplier);

  return {
    currentPlanId,
    currentPlanName,
    currentMultiplier: resolved.multiplier,
    hasOverride: resolved.override !== null && resolved.override.multiplier > subMultiplier,
    subscription: resolved.subscription
      ? {
          planId: activePlan?.id ?? resolved.subscription.plan_id,
          planName: activePlan?.name ?? resolved.subscription.plan_id,
          multiplier: subMultiplier,
          status: resolved.subscription.status,
          currentPeriodEnd: resolved.subscription.current_period_end,
          cancelAtPeriodEnd: resolved.subscription.cancel_at_period_end,
          unitAmountCents: subscriptionPrice?.unitAmountCents ?? null,
          interval: subscriptionPrice?.interval ?? null,
        }
      : null,
    plans,
    canManageSubscription: Boolean(
      config.stripeSecretKey &&
      (resolved.subscription !== null || user.stripe_customer_id !== null),
    ),
    canUpgrade: hasHigherPlan,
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
  if (!plan) {
    throw new HttpStatusError(400, 'Unknown Scout plan.');
  }

  return await doWithLock(`scout:checkout:${user.id}`, { timeout: 10000 }, async () => {
    const existingActive = await selectOptionalActiveCourseAgentSubscriptionForUser(user.id);
    if (existingActive) {
      return await createCourseAgentPortalSession({
        user,
        host,
        returnPath,
        targetPlanId: plan.id,
      });
    }

    const [customerId, price] = await Promise.all([
      getOrCreateStripeCustomerId(user.id, { name: user.name }),
      getRecurringPriceForProduct(plan.stripeProductId),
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
    for await (const subscription of stripe.subscriptions.list({ customer: customerId })) {
      const item = extractSubscriptionItemDetails(subscription);
      if (
        item &&
        isCourseAgentStripeSubscription(subscription, item.stripeProductId) &&
        subscription.status !== 'incomplete_expired'
      ) {
        throw new HttpStatusError(
          400,
          'You already have a Scout subscription. Refresh your settings to manage it.',
        );
      }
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
  const plansKey =
    products.length > 0
      ? products.map((p) => `${p.product}:${p.prices.join('|')}`).join(',')
      : 'manage_only';
  const cacheKey = `v2:stripe:course_agent_portal_config:${plansKey}`;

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
    selectOptionalActiveCourseAgentSubscriptionForUser(user.id),
  ]);

  if (!freshUser.stripe_customer_id) {
    throw new HttpStatusError(400, 'No billing account found for this user.');
  }

  const stripe = getStripeClient();

  if (targetPlanId && activeSub) {
    const targetPlan = findCourseAgentPlanById(targetPlanId);
    if (!targetPlan) {
      throw new HttpStatusError(400, 'Unknown Scout plan.');
    }
    const currentMultiplier = resolveSubscriptionPlan(activeSub)?.multiplier ?? 1;
    if (targetPlan.multiplier <= currentMultiplier) {
      throw new HttpStatusError(
        400,
        'Downgrades are not available mid-cycle. Cancel your current plan and re-subscribe after it ends.',
      );
    }
    const [stripeSub, targetPrice] = await Promise.all([
      stripe.subscriptions.retrieve(activeSub.stripe_subscription_id),
      getRecurringPriceForProduct(targetPlan.stripeProductId),
    ]);
    const item = stripeSub.items.data.at(0);
    if (!item) {
      throw new Error(`Stripe subscription ${activeSub.stripe_subscription_id} has no items.`);
    }
    // Include only the current and target higher-tier plan so Stripe never exposes lower tiers.
    const configurationId = await getOrCreateCourseAgentPortalConfigurationId([
      { productId: activeSub.stripe_product_id, priceId: activeSub.stripe_price_id },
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
          redirect: { return_url: syncReturnUrl },
        },
      },
    });
    return { url: session.url };
  }

  // General subscription management disables plan switching so downgrades go through cancellation.
  const configurationId = await getOrCreateCourseAgentPortalConfigurationId();
  const session = await stripe.billingPortal.sessions.create({
    customer: freshUser.stripe_customer_id,
    configuration: configurationId,
    return_url: fullReturnUrl,
  });
  return { url: session.url };
}
