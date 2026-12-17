import crypto from 'node:crypto';

import Stripe from 'stripe';
import { afterAll, afterEach, assert, beforeAll, describe, expect, test, vi } from 'vitest';

import {
  UsageDecisionSchema,
  type UsageReport,
  emptyUsage,
} from '@prairielearn/course-agent-types';
import { execute, loadSqlEquiv, queryRows } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { withResolvers } from '@prairielearn/utils';

import { run as reconcileSubscriptions } from '../ee/cron/reconcileCourseAgentSubscriptions.js';
import * as stripeLib from '../ee/lib/billing/stripe.js';
import {
  COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
  sanitizeCourseAgentReturnPath,
  syncStripeCourseAgentSubscription,
} from '../ee/lib/course-agent/subscriptions.js';
import { selectCourseAgentUsageLimits } from '../ee/lib/course-agent/usage.js';
import { insertCourseAgentConversation } from '../ee/models/course-agent-conversation.js';
import { selectOptionalLiveCourseAgentSubscriptionForUser } from '../ee/models/course-agent-subscription.js';
import { getUserTrpcUrl } from '../lib/client/url.js';
import { RuntimeConfigSchema, config } from '../lib/config.js';
import { AuditEventSchema } from '../lib/db-types.js';
import { createUserTrpcClient } from '../trpc/user/client.js';

import * as helperServer from './helperServer.js';
import { getOrCreateUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const WEBHOOK_SECRET = 'whsec_test_course_agent_subscriptions';
const SERVICE_TOKEN = 'test-course-agent-service-token';
const PRO_PRODUCT_ID = 'prod_scout_pro';
const MAX_PRODUCT_ID = 'prod_scout_max';
const PRO_PRICE_ID = 'price_scout_pro_monthly';
const MAX_PRICE_ID = 'price_scout_max_monthly';

const TEST_PLANS = [
  { id: 'free', name: 'Free', sessionLimitDollars: 2, weeklyLimitDollars: 10 },
  {
    id: 'pro',
    name: 'Pro',
    sessionLimitDollars: 10,
    weeklyLimitDollars: 50,
    stripeProductId: PRO_PRODUCT_ID,
  },
  {
    id: 'max',
    name: 'Max',
    sessionLimitDollars: 40,
    weeklyLimitDollars: 200,
    stripeProductId: MAX_PRODUCT_ID,
  },
];

function makeStripePrice(id: string, productId: string, unitAmount: number): Stripe.Price {
  return {
    id,
    object: 'price',
    billing_scheme: 'per_unit',
    currency: 'usd',
    unit_amount: unitAmount,
    product: productId,
    recurring: { interval: 'month', interval_count: 1 },
  } as unknown as Stripe.Price;
}

function makeStripeSubscription({
  id,
  customerId,
  userId,
  productId,
  priceId,
  status = 'active',
  cancelAtPeriodEnd = false,
  cancelAtUnix = null,
  currentPeriodEndUnix = Math.floor(Date.UTC(2027, 0, 12) / 1000),
  metadataType = COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
}: {
  id: string;
  customerId: string;
  userId?: string;
  productId: string;
  priceId: string;
  status?: Stripe.Subscription.Status;
  cancelAtPeriodEnd?: boolean;
  cancelAtUnix?: number | null;
  currentPeriodEndUnix?: number;
  metadataType?: string | null;
}): Stripe.Subscription {
  const metadata: Record<string, string> = {};
  if (metadataType) metadata.prairielearn_type = metadataType;
  if (userId) metadata.prairielearn_user_id = userId;
  return {
    id,
    object: 'subscription',
    latest_invoice: { status: 'paid' },
    customer: customerId,
    status,
    cancel_at: cancelAtUnix,
    cancel_at_period_end: cancelAtPeriodEnd,
    metadata,
    items: {
      object: 'list',
      data: [
        {
          id: `si_${id}`,
          object: 'subscription_item',
          current_period_end: currentPeriodEndUnix,
          price: makeStripePrice(priceId, productId, productId === PRO_PRODUCT_ID ? 2000 : 10000),
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

function usageReport(outputTokens = 0): UsageReport {
  return {
    reportId: crypto.randomUUID(),
    model: 'gpt-6-luna',
    usage: { ...emptyUsage(), outputTokens },
  };
}

async function reportUsage(agentId: string, report: UsageReport) {
  const res = await fetch(`${siteUrl}/pl/api/course-agent/conversations/${agentId}/usage`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SERVICE_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(report),
  });
  expect(res.status).toBe(200);
  return UsageDecisionSchema.parse(await res.json());
}

describe('Course agent subscriptions', { timeout: 60_000, concurrent: false }, () => {
  const stripeHelper = new Stripe('sk_test_fake');

  test('keeps custom Free limits from before plan configuration', () => {
    const parsed = RuntimeConfigSchema.parse({
      courseAgentSessionLimitDollars: 0.5,
      courseAgentWeeklyLimitDollars: 4,
    });
    expect(parsed.courseAgentPlans).toEqual([
      { id: 'free', name: 'Free', sessionLimitDollars: 0.5, weeklyLimitDollars: 4 },
    ]);
  });

  test('validates ratios against the effective Free limits during migration', () => {
    const plans = [
      TEST_PLANS[0],
      { ...TEST_PLANS[1], sessionLimitDollars: 4, weeklyLimitDollars: 10 },
    ];
    expect(
      RuntimeConfigSchema.parse({ courseAgentPlans: plans, courseAgentWeeklyLimitDollars: 5 })
        .courseAgentPlans[0].weeklyLimitDollars,
    ).toBe(5);
    expect(RuntimeConfigSchema.safeParse({ courseAgentPlans: plans }).success).toBe(false);
  });

  beforeAll(async () => {
    await withConfig(
      {
        isEnterprise: true,
        stripeSecretKey: 'sk_test_fake',
        stripeWebhookSigningSecret: [WEBHOOK_SECRET],
        courseAgentServiceUrl: 'http://course-agent.test',
        courseAgentServiceToken: [SERVICE_TOKEN],
      },
      async () => {
        await helperServer.before()();
      },
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stripeLib.clearStripeProductCache(PRO_PRODUCT_ID);
    await stripeLib.clearStripeProductCache(MAX_PRODUCT_ID);
  });

  afterAll(helperServer.after);

  function stubStripeClient() {
    const proPrice = makeStripePrice(PRO_PRICE_ID, PRO_PRODUCT_ID, 2000);
    const maxPrice = makeStripePrice(MAX_PRICE_ID, MAX_PRODUCT_ID, 10000);
    const mockClient = {
      checkout: {
        sessions: {
          list: vi.fn().mockReturnValue([]),
          expire: vi.fn(),
          create: vi.fn(),
          retrieve: vi.fn(),
        },
      },
      billingPortal: {
        configurations: {
          list: vi.fn().mockResolvedValue({ data: [] }),
          create: vi.fn().mockResolvedValue({ id: 'bpc_test_123' }),
        },
        sessions: {
          create: vi.fn().mockResolvedValue({
            url: 'https://billing.stripe.com/p/session/bps_test_123',
          }),
        },
      },
      invoices: { list: vi.fn().mockResolvedValue({ data: [] }) },
      subscriptionSchedules: {
        retrieve: vi.fn(),
        release: vi.fn(),
      },
      subscriptions: {
        update: vi.fn(),
        list: vi.fn().mockReturnValue([]),
        retrieve: vi.fn(),
      },
      webhooks: stripeHelper.webhooks,
    };
    vi.spyOn(stripeLib, 'getStripeClient').mockReturnValue(mockClient as unknown as Stripe);
    vi.spyOn(stripeLib, 'getDefaultPriceForStripeProduct').mockImplementation(
      async (productId: string) => {
        if (productId === PRO_PRODUCT_ID) return proPrice;
        if (productId === MAX_PRODUCT_ID) return maxPrice;
        throw new Error(`Unexpected product ${productId}`);
      },
    );
    vi.spyOn(stripeLib, 'getOrCreateStripeCustomerId').mockImplementation(async (userId) => {
      await execute(sql.set_stripe_customer, {
        cid: 'cus_created_test',
        uid: userId,
      });
      return 'cus_created_test';
    });
    return mockClient;
  }

  test('resets usage only for confirmed upgrades and preserves the grant during payment recovery', async () => {
    const user = await getOrCreateUser({
      uid: 'scout-sub-usage@example.com',
      name: 'Scout Usage User',
      uin: 'scout-sub-usage',
      email: 'scout-sub-usage@example.com',
    });
    const conversation = await insertCourseAgentConversation({
      course_id: '1',
      user_id: user.id,
      agent_conversation_id: crypto.randomUUID(),
      title: 'Usage test',
    });

    await withConfig(
      {
        courseAgentServiceToken: [SERVICE_TOKEN],
        courseAgentPlans: TEST_PLANS,
      },
      async () => {
        const stripe = stubStripeClient();
        await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_usage_1' });
        async function sync(subscription: Stripe.Subscription) {
          stripe.subscriptions.retrieve.mockResolvedValueOnce(subscription);
          await syncStripeCourseAgentSubscription({
            context: { source: 'reconciliation' },
            subscriptionId: subscription.id,
          });
        }
        // gpt-6-luna output costs $0.50 per million tokens, so 4M tokens = $2 (100% of Free 5h limit).
        expect(
          await reportUsage(conversation.agent_conversation_id, usageReport(4_000_000)),
        ).toMatchObject({ status: 'limited' });

        // Upgrading Free (1x) -> Pro (5x) resets current window usage to 0% and unblocks immediately.
        const proSub = makeStripeSubscription({
          id: 'sub_usage_1',
          customerId: 'cus_usage_1',
          userId: user.id,
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
          status: 'active',
        });
        await sync({ ...proSub, latest_invoice: { status: 'open' } as Stripe.Invoice });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBe(1);
        await sync(proSub);

        expect(await reportUsage(conversation.agent_conversation_id, usageReport())).toEqual({
          status: 'allowed',
        });
        const afterProUpgrade = await selectCourseAgentUsageLimits(user.id);
        expect(afterProUpgrade[0].used).toBe(0);
        expect(afterProUpgrade[1].used).toBe(0);

        // Spend $5 on Pro (50% of $10 session limit).
        expect(
          await reportUsage(conversation.agent_conversation_id, usageReport(10_000_000)),
        ).toEqual({ status: 'allowed' });
        const midPro = await selectCourseAgentUsageLimits(user.id);
        expect(midPro[0].used).toBeCloseTo(0.5, 5);

        // Replaying the same Pro subscription sync must NOT reset usage again.
        await sync(proSub);
        const afterReplay = await selectCourseAgentUsageLimits(user.id);
        expect(afterReplay[0].used).toBeCloseTo(0.5, 5);

        // Upgrading Pro (5x) -> Max (20x) resets usage to 0% and raises the session limit to $40.
        const maxSub = makeStripeSubscription({
          id: 'sub_usage_1',
          customerId: 'cus_usage_1',
          userId: user.id,
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
          status: 'active',
        });
        await sync({ ...maxSub, status: 'past_due' });
        expect((await selectOptionalLiveCourseAgentSubscriptionForUser(user.id))?.plan_id).toBe(
          'pro',
        );
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.5, 5);
        // An older response arrives after another worker has granted Max.
        const started = withResolvers<boolean>();
        const response = withResolvers<Stripe.Subscription>();
        stripe.subscriptions.retrieve.mockImplementationOnce(() => {
          started.resolve(true);
          return response.promise;
        });
        const stale = syncStripeCourseAgentSubscription({
          subscriptionId: proSub.id,
          context: { source: 'reconciliation' },
        });
        await started.promise;
        await sync(maxSub);
        stripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
        response.resolve(proSub);
        expect((await stale)?.saved.plan_id).toBe('max');
        const afterMaxUpgrade = await selectCourseAgentUsageLimits(user.id);
        expect(afterMaxUpgrade[0].used).toBe(0);

        // Spend $8 on Max (20% of $40 session limit).
        expect(
          await reportUsage(conversation.agent_conversation_id, usageReport(16_000_000)),
        ).toEqual({ status: 'allowed' });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.2, 5);

        // The terminal webhook may be delayed past a scheduled cancellation.
        await sync({ ...maxSub, cancel_at: Math.floor(Date.now() / 1000) - 1 });
        expect((await selectCourseAgentUsageLimits(user.id))[1].used).toBeCloseTo(0.8, 5);
        await sync(maxSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.2, 5);

        // Downgrading Max (20x) -> Pro (5x) must NOT reset usage ($8 / $10 = 80%).
        await sync(proSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.8, 5);

        // past_due keeps Pro limits; canceled drops back to Free ($2 limit -> limited).
        await sync({ ...proSub, status: 'past_due' });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.8, 5);

        await sync(proSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.8, 5);
        await sync({ ...proSub, status: 'canceled' });
        expect((await selectCourseAgentUsageLimits(user.id))[1].used).toBeCloseTo(0.8, 5);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();
        expect(await reportUsage(conversation.agent_conversation_id, usageReport())).toMatchObject({
          status: 'limited',
        });
      },
    );
  });

  test('processes signed Stripe subscription webhooks and ignores unrelated subscriptions', async () => {
    const user = await getOrCreateUser({
      uid: 'scout-sub-webhook@example.com',
      name: 'Scout Webhook User',
      uin: 'scout-sub-webhook',
      email: 'scout-sub-webhook@example.com',
    });

    await withConfig(
      {
        isEnterprise: true,
        stripeSecretKey: 'sk_test_fake',
        stripeWebhookSigningSecret: [WEBHOOK_SECRET],
        courseAgentPlans: TEST_PLANS,
      },
      async () => {
        const stripe = stubStripeClient();

        await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_webhook_1' });
        const subscriptions = new Map<string, Stripe.Subscription>();
        stripe.subscriptions.retrieve.mockImplementation(async (id: string) =>
          subscriptions.get(id),
        );
        const sendWebhook = async (
          event: {
            id: string;
            object: string;
            type: string;
            data: { object: Stripe.Subscription };
          },
          current = event.data.object,
        ) => {
          subscriptions.set(current.id, current);
          const payload = JSON.stringify(event);
          const signature = stripeHelper.webhooks.generateTestHeaderString({
            payload,
            secret: WEBHOOK_SECRET,
          });
          return await fetch(`${siteUrl}/pl/webhooks/stripe`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Stripe-Signature': signature,
            },
            body: payload,
          });
        };

        // Unrelated subscription without Scout metadata or configured product is ignored.
        const unrelatedRes = await sendWebhook({
          id: 'evt_unrelated',
          object: 'event',
          type: 'customer.subscription.created',
          data: {
            object: makeStripeSubscription({
              id: 'sub_unrelated_1',
              customerId: 'cus_unrelated',
              userId: user.id,
              productId: 'prod_something_else',
              priceId: 'price_something_else',
              metadataType: null,
            }),
          },
        });
        expect(unrelatedRes.status).toBe(204);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();

        const foreign = await sendWebhook({
          id: 'evt_foreign',
          object: 'event',
          type: 'customer.subscription.created',
          data: {
            object: makeStripeSubscription({
              id: 'sub_foreign',
              userId: user.id,
              customerId: 'cus_foreign',
              productId: PRO_PRODUCT_ID,
              priceId: PRO_PRICE_ID,
            }),
          },
        });
        expect(foreign.status).toBe(204);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();

        // Scout subscription webhook creates row and audit event.
        const createdRes = await sendWebhook({
          id: 'evt_created',
          object: 'event',
          type: 'customer.subscription.created',
          data: {
            object: makeStripeSubscription({
              id: 'sub_webhook_1',
              customerId: 'cus_webhook_1',
              userId: user.id,
              productId: PRO_PRODUCT_ID,
              priceId: PRO_PRICE_ID,
              status: 'active',
            }),
          },
        });
        expect(createdRes.status).toBe(204);

        const active = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        assert.isNotNull(active);
        expect(active.plan_id).toBe('pro');
        expect(active.status).toBe('active');

        const auditEvents = await queryRows(
          sql.subscription_audit_events,
          { user_id: user.id },
          AuditEventSchema,
        );
        expect(auditEvents).toHaveLength(1);
        expect(auditEvents[0].action).toBe('insert');
        expect(auditEvents[0].context).toMatchObject({
          source: 'stripe_webhook',
          stripe_event_id: 'evt_created',
          stripe_event_type: 'customer.subscription.created',
        });

        // Billing Portal sets cancel_at without setting cancel_at_period_end.
        const cancelAtUnix = Math.floor(Date.UTC(2027, 0, 12) / 1000);
        const scheduledCancelRes = await sendWebhook({
          id: 'evt_scheduled_cancel',
          object: 'event',
          type: 'customer.subscription.updated',
          data: {
            object: makeStripeSubscription({
              id: 'sub_webhook_1',
              customerId: 'cus_webhook_1',
              userId: user.id,
              productId: PRO_PRODUCT_ID,
              priceId: PRO_PRICE_ID,
              status: 'active',
              cancelAtPeriodEnd: false,
              cancelAtUnix,
            }),
          },
        });
        expect(scheduledCancelRes.status).toBe(204);
        const canceling = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        assert.isNotNull(canceling);
        expect(canceling.access_ends_at).toEqual(new Date(cancelAtUnix * 1000));
        expect(
          await queryRows(sql.subscription_audit_events, { user_id: user.id }, AuditEventSchema),
        ).toHaveLength(2);

        // The replacement webhook can arrive before Stripe delivers the cancellation.
        const canceled = makeStripeSubscription({
          id: 'sub_webhook_1',
          customerId: 'cus_webhook_1',
          userId: user.id,
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
          status: 'canceled',
        });
        const replacement = makeStripeSubscription({
          id: 'sub_webhook_2',
          customerId: 'cus_webhook_1',
          userId: user.id,
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
        });
        subscriptions.set(canceled.id, canceled);
        const replacements = await Promise.all(
          Array.from({ length: 8 }, () =>
            sendWebhook({
              id: 'evt_replacement',
              object: 'event',
              type: 'customer.subscription.created',
              data: { object: replacement },
            }),
          ),
        );
        for (const response of replacements) expect(response.status).toBe(204);
        const granted = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        expect(granted).toMatchObject({ stripe_subscription_id: replacement.id, plan_id: 'max' });
        const deletedRes = await sendWebhook({
          id: 'evt_deleted',
          object: 'event',
          type: 'customer.subscription.deleted',
          data: { object: canceled },
        });
        expect(deletedRes.status).toBe(204);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toEqual(granted);

        const lateUpdate = await sendWebhook(
          {
            id: 'evt_delayed',
            object: 'event',
            type: 'customer.subscription.updated',
            data: { object: { ...canceled, status: 'active' } },
          },
          canceled,
        );
        expect(lateUpdate.status).toBe(204);
        expect(
          await queryRows(sql.subscription_audit_events, { user_id: user.id }, AuditEventSchema),
        ).toHaveLength(4);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toEqual(granted);

        await sendWebhook({
          id: 'evt_replacement_deleted',
          object: 'event',
          type: 'customer.subscription.deleted',
          data: { object: { ...replacement, status: 'canceled' } },
        });
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();
      },
    );
  });

  test('serves user tRPC billing procedures and return route with ownership and redirect checks', async () => {
    const trpcClient = createUserTrpcClient({
      csrfToken: generatePrefixCsrfToken(
        { url: getUserTrpcUrl(), authn_user_id: '1' },
        config.secretKey,
      ),
      urlBase: siteUrl,
    });

    expect(sanitizeCourseAgentReturnPath('https://evil.example/pl/course/1')).toBe('/pl/settings');
    expect(sanitizeCourseAgentReturnPath('//evil.example/pl/course/1')).toBe('/pl/settings');
    expect(sanitizeCourseAgentReturnPath('/pl/course/1/course_admin?scout_upgraded=1&tab=a')).toBe(
      '/pl/course/1/course_admin?tab=a',
    );

    await withConfig(
      {
        isEnterprise: true,
        stripeSecretKey: 'sk_test_fake',
        courseAgentPlans: TEST_PLANS,
        features: { ...config.features, 'course-agent-subscriptions': true },
      },
      async () => {
        const mockStripe = stubStripeClient();

        // The catalog exposes prices without publishing the configured limits.
        const local = await trpcClient.courseAgentBilling.status.query();
        expect(local.billing.plans).toEqual([]);
        expect(stripeLib.getDefaultPriceForStripeProduct).not.toHaveBeenCalled();
        const settings = await trpcClient.courseAgentBilling.details.query();
        expect(settings.billing.plans).toEqual([]);
        expect(stripeLib.getDefaultPriceForStripeProduct).not.toHaveBeenCalled();
        const initial = await trpcClient.courseAgentBilling.catalog.query();
        expect(initial.billing.currentPlanId).toBe('free');
        expect(initial.billing.canUpgrade).toBe(true);
        expect(initial.billing.plans.map((p) => [p.id, p.unitAmountCents])).toEqual([
          ['pro', 2000],
          ['max', 10000],
        ]);

        // Two tabs opening Checkout should share one session at the current price.
        const sessions = mockStripe.checkout.sessions;
        const open = new Map<string, object>([
          [
            'cs_old',
            {
              id: 'cs_old',
              url: 'https://checkout.stripe.com/old',
              cancel_url: `${siteUrl}/pl/settings`,
              metadata: {
                prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
                prairielearn_price_id: 'price_old',
              },
            },
          ],
          ['cs_other', { id: 'cs_other', metadata: { prairielearn_type: 'ai_grading_credits' } }],
        ]);
        sessions.list.mockImplementation(() => [...open.values()]);
        sessions.expire.mockImplementation(async (id: string) => open.delete(id));
        sessions.create.mockImplementation(async (input: Stripe.Checkout.SessionCreateParams) => {
          const session = {
            ...input,
            id: 'cs_test_123',
            url: 'https://checkout.stripe.com/c/pay/cs_test_123',
          };
          open.set(session.id, session);
          return session;
        });
        const startCheckout = () =>
          trpcClient.courseAgentBilling.createCheckout.mutate({
            planId: 'pro',
            returnPath: 'https://evil.example/phish',
          });
        const [checkout, secondTab] = await Promise.all([startCheckout(), startCheckout()]);
        await expect(
          trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'max' }),
        ).rejects.toThrow(/Refresh/);
        await expect(trpcClient.courseAgentBilling.createPortalSession.mutate({})).rejects.toThrow(
          /No Scout subscription/,
        );
        expect(secondTab).toEqual(checkout);
        expect(sessions.create).toHaveBeenCalledTimes(1);
        expect([...open.keys()]).toEqual(['cs_other', 'cs_test_123']);
        open.delete('cs_test_123');
        expect(checkout.url).toBe('https://checkout.stripe.com/c/pay/cs_test_123');
        expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            mode: 'subscription',
            cancel_url: `${siteUrl}/pl/settings`,
            metadata: expect.objectContaining({
              prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
              prairielearn_user_id: '1',
              prairielearn_plan_id: 'pro',
            }),
          }),
        );

        // Checkout return route rejects a session owned by another user.
        mockStripe.checkout.sessions.retrieve.mockResolvedValueOnce({
          id: 'cs_other_user',
          mode: 'subscription',
          metadata: {
            prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
            prairielearn_user_id: '999999',
          },
          subscription: null,
        });
        const badReturn = await fetch(
          `${siteUrl}/pl/course_agent/billing/return?session_id=cs_other_user&return_to=/pl/course/1`,
          { redirect: 'manual' },
        );
        expect(badReturn.status).toBe(400);

        // Checkout return route syncs subscription and redirects safely with scout_upgraded=1.
        const proSub = makeStripeSubscription({
          id: 'sub_trpc_1',
          customerId: 'cus_created_test',
          userId: '1',
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
          status: 'active',
        });
        mockStripe.checkout.sessions.retrieve.mockResolvedValueOnce({
          id: 'cs_valid_1',
          mode: 'subscription',
          metadata: {
            prairielearn_type: COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
            prairielearn_user_id: '1',
          },
          subscription: proSub,
        });
        const predecessor = { ...proSub, id: 'sub_expiring', status: 'incomplete' };
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(predecessor);
        await syncStripeCourseAgentSubscription({
          context: { source: 'reconciliation' },
          subscriptionId: predecessor.id,
        });
        mockStripe.subscriptions.retrieve
          .mockResolvedValueOnce({ ...predecessor, status: 'incomplete_expired' })
          .mockResolvedValueOnce(proSub);
        mockStripe.subscriptions.list.mockReturnValueOnce([proSub]);
        await expect(
          trpcClient.courseAgentBilling.createCheckout.mutate({ planId: 'pro' }),
        ).rejects.toThrow(/already have a Scout subscription/);
        expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
        expect((await trpcClient.courseAgentBilling.status.query()).billing.currentPlanId).toBe(
          'pro',
        );
        mockStripe.subscriptions.retrieve.mockClear();
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(proSub);
        const goodReturn = await fetch(
          `${siteUrl}/pl/course_agent/billing/return?session_id=cs_valid_1&return_to=${encodeURIComponent('/pl/course/1/course_admin')}`,
          { redirect: 'manual' },
        );
        expect(goodReturn.status).toBe(302);
        expect(goodReturn.headers.get('location')).toBe(
          '/pl/course/1/course_admin?scout_upgraded=1',
        );

        const newPrice = makeStripePrice('price_new_pro', PRO_PRODUCT_ID, 3000);
        vi.mocked(stripeLib.getDefaultPriceForStripeProduct).mockImplementation(async (id) =>
          id === PRO_PRODUCT_ID ? newPrice : makeStripePrice(MAX_PRICE_ID, MAX_PRODUCT_ID, 10000),
        );
        const localPro = await trpcClient.courseAgentBilling.status.query();
        expect(localPro.billing.currentPlanId).toBe('pro');
        expect(mockStripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
        const cancelAt = 1800000000;
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({ ...proSub, cancel_at: cancelAt });
        const repriced = await trpcClient.courseAgentBilling.catalog.query();
        expect(repriced.billing.subscription?.currentPeriodEnd).toEqual(new Date(cancelAt * 1000));
        expect(repriced.billing.subscription?.cancelAtPeriodEnd).toBe(true);
        expect(repriced.billing.subscription?.unitAmountCents).toBe(2000);
        expect(repriced.billing.plans[0].unitAmountCents).toBe(3000);

        // Once subscribed to Pro, requesting Max uses Billing Portal subscription_update_confirm
        // instead of creating a duplicate Checkout subscription.
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
          ...proSub,
          cancel_at: cancelAt,
          cancel_at_period_end: true,
        });
        const upgradePortal = await trpcClient.courseAgentBilling.createPortalSession.mutate({
          targetPlanId: 'max',
          returnPath: '/pl/course/1/course_admin',
        });
        expect(upgradePortal.url).toBe('https://billing.stripe.com/p/session/bps_test_123');
        expect(mockStripe.billingPortal.configurations.create).toHaveBeenCalledWith(
          expect.objectContaining({
            features: expect.objectContaining({
              subscription_update: expect.objectContaining({
                enabled: true,
                schedule_at_period_end: { conditions: [{ type: 'decreasing_item_amount' }] },
                products: [
                  { product: MAX_PRODUCT_ID, prices: [MAX_PRICE_ID] },
                  { product: PRO_PRODUCT_ID, prices: [PRO_PRICE_ID] },
                ],
              }),
            }),
          }),
        );
        expect(mockStripe.billingPortal.sessions.create).toHaveBeenCalledWith(
          expect.objectContaining({
            customer: 'cus_created_test',
            flow_data: expect.objectContaining({
              type: 'subscription_update_confirm',
              subscription_update_confirm: {
                subscription: 'sub_trpc_1',
                items: [{ id: 'si_sub_trpc_1', price: MAX_PRICE_ID, quantity: 1 }],
              },
            }),
          }),
        );

        // Max has no upgrade, but can switch to Pro at the next renewal.
        const maxSub = makeStripeSubscription({
          id: 'sub_trpc_1',
          customerId: 'cus_created_test',
          userId: '1',
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
          status: 'active',
        });
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
        const portalReturn = await fetch(
          `${siteUrl}/pl/course_agent/billing/return?subscription_id=${maxSub.id}`,
          { redirect: 'manual' },
        );
        expect(portalReturn.headers.get('location')).toBe('/pl/settings?scout_upgraded=1');

        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
        const manageReturn = await fetch(
          `${siteUrl}/pl/course_agent/billing/return?subscription_id=${maxSub.id}&manage=1`,
          { redirect: 'manual' },
        );
        expect(manageReturn.headers.get('location')).toBe('/pl/settings');

        const maxStatus = await trpcClient.courseAgentBilling.status.query();
        expect(maxStatus.billing.currentPlanId).toBe('max');
        expect(maxStatus.billing.canUpgrade).toBe(false);
        expect(maxStatus.billing.canManageSubscription).toBe(true);

        expect(maxStatus.billing.canChangePlan).toBe(true);
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
        await trpcClient.courseAgentBilling.createPortalSession.mutate({
          targetPlanId: 'pro',
          returnPath: '/pl/settings',
        });
        expect(mockStripe.billingPortal.sessions.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            flow_data: expect.objectContaining({
              subscription_update_confirm: expect.objectContaining({
                items: [{ id: 'si_sub_trpc_1', price: 'price_new_pro', quantity: 1 }],
              }),
              after_completion: {
                type: 'redirect',
                redirect: { return_url: expect.stringContaining('manage=1') },
              },
            }),
          }),
        );
        expect((await trpcClient.courseAgentBilling.status.query()).billing.currentPlanId).toBe(
          'max',
        );
        const scheduledMax = { ...maxSub, schedule: 'sub_sched_test' };
        const downgrade = {
          current_phase: { end_date: 1800000000 },
          phases: [
            {
              start_date: 1800000000,
              items: [{ price: makeStripePrice(PRO_PRICE_ID, PRO_PRODUCT_ID, 2000) }],
            },
          ],
        };
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(scheduledMax);
        mockStripe.subscriptionSchedules.retrieve.mockResolvedValueOnce(downgrade);
        expect((await trpcClient.courseAgentBilling.details.query()).billing).toMatchObject({
          currentPlanId: 'max',
          scheduledPlanName: 'Pro',
          canChangePlan: true,
          canManageSubscription: true,
        });
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(scheduledMax);
        mockStripe.subscriptionSchedules.retrieve.mockResolvedValueOnce(downgrade);
        await trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'max' });
        expect(mockStripe.billingPortal.sessions.create).toHaveBeenLastCalledWith({
          customer: 'cus_created_test',
          configuration: 'bpc_test_123',
          return_url: expect.stringContaining('&manage=1'),
        });
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
          ...maxSub,
          cancel_at_period_end: true,
        });
        await trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'pro' });
        expect(mockStripe.billingPortal.sessions.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            flow_data: expect.objectContaining({ type: 'subscription_update_confirm' }),
          }),
        );
        expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
        expect(mockStripe.subscriptionSchedules.release).not.toHaveBeenCalled();

        const configurations = mockStripe.billingPortal.configurations;
        const saved: Stripe.BillingPortal.ConfigurationCreateParams[] = [];
        configurations.list.mockImplementation(async () => ({
          data: saved.map((entry) => ({ ...entry, id: 'bpc_manage' })),
        }));
        configurations.create.mockImplementation(
          async (params: Stripe.BillingPortal.ConfigurationCreateParams) => {
            saved.push(params);
            return { id: 'bpc_manage' };
          },
        );
        configurations.create.mockClear();
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(scheduledMax);
        await trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'free' });
        expect(mockStripe.billingPortal.sessions.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            customer: 'cus_created_test',
            flow_data: expect.objectContaining({
              type: 'subscription_cancel',
              subscription_cancel: { subscription: maxSub.id },
              after_completion: {
                type: 'redirect',
                redirect: { return_url: expect.stringContaining('&manage=1') },
              },
            }),
          }),
        );
        expect(mockStripe.subscriptionSchedules.release).not.toHaveBeenCalled();
        expect(mockStripe.subscriptions.update).not.toHaveBeenCalled();
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
          ...maxSub,
          customer: 'cus_other',
        });
        await expect(
          trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'free' }),
        ).rejects.toThrow(/Refresh/);

        const openPortal = () =>
          trpcClient.courseAgentBilling.createPortalSession.mutate({ returnPath: '/pl/settings' });
        const portals = await Promise.all([openPortal(), openPortal()]);
        for (const portal of portals) {
          expect(portal.url).toBe('https://billing.stripe.com/p/session/bps_test_123');
        }
        expect(configurations.create).toHaveBeenCalledTimes(1);
        expect(mockStripe.billingPortal.configurations.create).toHaveBeenCalledWith(
          expect.objectContaining({
            features: expect.objectContaining({
              subscription_update: { enabled: false },
            }),
          }),
        );

        // Even if the feature flag is turned off later, an active subscriber can still view
        // status and open the general portal to cancel or manage billing.
        await withConfig(
          { features: { ...config.features, 'course-agent-subscriptions': false } },
          async () => {
            vi.mocked(stripeLib.getDefaultPriceForStripeProduct).mockRejectedValue(
              new Error('Unavailable catalog'),
            );
            mockStripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
            const subStatus = await trpcClient.courseAgentBilling.details.query();
            expect(subStatus.billing.currentPlanId).toBe('max');
            // Switching to Free must still work during a sales pause.
            expect(subStatus.billing.canChangePlan).toBe(true);
            expect(subStatus.billing.canUpgrade).toBe(false);
            expect(subStatus.billing.canManageSubscription).toBe(true);
            mockStripe.subscriptions.retrieve.mockResolvedValueOnce(maxSub);
            await trpcClient.courseAgentBilling.createPortalSession.mutate({
              targetPlanId: 'free',
            });
            expect(mockStripe.billingPortal.sessions.create).toHaveBeenLastCalledWith(
              expect.objectContaining({
                flow_data: expect.objectContaining({ type: 'subscription_cancel' }),
              }),
            );
            await expect(
              trpcClient.courseAgentBilling.createPortalSession.mutate({ targetPlanId: 'pro' }),
            ).rejects.toThrow(/not enabled/);

            mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
              ...maxSub,
              status: 'unpaid',
            });
            const unpaid = await trpcClient.courseAgentBilling.details.query();
            expect(unpaid.billing).toMatchObject({
              currentPlanId: 'free',
              canManageSubscription: true,
              canUpgrade: false,
              subscription: { status: 'unpaid' },
            });
            expect((await trpcClient.courseAgentBilling.status.query()).billing.currentPlanId).toBe(
              'free',
            );
            const managePortal = await trpcClient.courseAgentBilling.createPortalSession.mutate({
              returnPath: '/pl/settings',
            });
            expect(managePortal.url).toBe('https://billing.stripe.com/p/session/bps_test_123');
          },
        );
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({ ...maxSub, status: 'canceled' });
        expect(
          (await trpcClient.courseAgentBilling.details.query()).billing.subscription,
        ).toBeNull();
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser('1')).toBeNull();
        const replacement = { ...maxSub, id: 'sub_recovered' };
        mockStripe.subscriptions.list.mockReturnValueOnce([replacement]);
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(replacement);
        expect((await trpcClient.courseAgentBilling.details.query()).billing.currentPlanId).toBe(
          'max',
        );
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce({
          ...replacement,
          status: 'canceled',
        });
        await reconcileSubscriptions();
        expect((await trpcClient.courseAgentBilling.status.query()).billing.currentPlanId).toBe(
          'free',
        );
        const late = { ...maxSub, id: 'sub_missed', status: 'past_due' };
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(late);
        function paidInvoice(product: string, paid_at: number) {
          return {
            data: [
              {
                status_transitions: { paid_at },
                lines: {
                  data: [
                    {
                      amount: 2000,
                      parent: { type: 'subscription_item_details' },
                      pricing: { price_details: { product } },
                    },
                  ],
                },
              },
            ],
          };
        }
        mockStripe.invoices.list.mockResolvedValueOnce(paidInvoice(PRO_PRODUCT_ID, 1710000000));
        mockStripe.subscriptions.list.mockReturnValueOnce([late]);
        await withConfig(
          { features: { ...config.features, 'course-agent-subscriptions': false } },
          reconcileSubscriptions,
        );
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser('1')).toMatchObject({
          plan_id: 'pro',
          usage_reset_at: new Date(1710000000000),
        });
        mockStripe.subscriptions.retrieve.mockResolvedValueOnce(late);
        mockStripe.invoices.list.mockResolvedValueOnce(paidInvoice(MAX_PRODUCT_ID, 1720000000));
        await syncStripeCourseAgentSubscription({
          context: { source: 'reconciliation' },
          subscriptionId: late.id,
        });
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser('1')).toMatchObject({
          plan_id: 'max',
          usage_reset_at: new Date(1720000000000),
        });
      },
    );
  });
});
