import crypto from 'node:crypto';

import type Stripe from 'stripe';
import { afterAll, afterEach, assert, beforeAll, describe, expect, test, vi } from 'vitest';

import { type UsageReport, emptyUsage } from '@prairielearn/course-agent-types';
import { execute, loadSqlEquiv, queryRows } from '@prairielearn/postgres';

import * as stripeLib from '../ee/lib/billing/stripe.js';
import {
  COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
  getCourseAgentBillingStatus,
  sanitizeCourseAgentReturnPath,
  syncStripeCourseAgentSubscription,
} from '../ee/lib/course-agent/subscriptions.js';
import {
  recordCourseAgentUsageReport,
  selectCourseAgentUsageLimits,
} from '../ee/lib/course-agent/usage.js';
import { insertCourseAgentConversation } from '../ee/models/course-agent-conversation.js';
import { selectOptionalLiveCourseAgentSubscriptionForUser } from '../ee/models/course-agent-subscription.js';
import { RuntimeConfigSchema } from '../lib/config.js';
import { AuditEventSchema } from '../lib/db-types.js';

import * as helperCourse from './helperCourse.js';
import * as helperDb from './helperDb.js';
import { getOrCreateUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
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

function makeStripeSubscription({
  id,
  customerId,
  userId,
  productId,
  priceId,
  status = 'active',
  cancelAtPeriodEnd = false,
  cancelAtUnix = null,
  latestInvoiceStatus = 'paid',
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
  latestInvoiceStatus?: string;
  metadataType?: string | null;
}): Stripe.Subscription {
  const metadata: Record<string, string> = {};
  if (metadataType) metadata.prairielearn_type = metadataType;
  if (userId) metadata.prairielearn_user_id = userId;
  return {
    id,
    object: 'subscription',
    latest_invoice: { status: latestInvoiceStatus },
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
          current_period_end: Math.floor(Date.UTC(2027, 0, 12) / 1000),
          price: {
            id: priceId,
            object: 'price',
            currency: 'usd',
            unit_amount: productId === PRO_PRODUCT_ID ? 2000 : 10000,
            product: productId,
            recurring: { interval: 'month', interval_count: 1 },
          },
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

function stubStripeSubscriptionRetrieve() {
  const retrieve = vi.fn();
  vi.spyOn(stripeLib, 'getStripeClient').mockReturnValue({
    subscriptions: { retrieve },
    invoices: { list: vi.fn().mockResolvedValue({ data: [] }) },
  } as unknown as Stripe);
  return async (subscription: Stripe.Subscription) => {
    retrieve.mockResolvedValueOnce(subscription);
    return await syncStripeCourseAgentSubscription({
      context: { source: 'stripe_webhook' },
      subscriptionId: subscription.id,
    });
  };
}

describe('Scout plan config and redirect sanitization', () => {
  test('blocks open redirects and strips scout_upgraded from return paths', () => {
    expect(sanitizeCourseAgentReturnPath('https://evil.example/pl/course/1')).toBe('/pl/settings');
    expect(sanitizeCourseAgentReturnPath('//evil.example/pl/course/1')).toBe('/pl/settings');
    expect(sanitizeCourseAgentReturnPath('/pl/course/1/course_admin?scout_upgraded=1&tab=a')).toBe(
      '/pl/course/1/course_admin?tab=a',
    );
  });

  test('preserves legacy Free limits and validates strictly increasing plan limits', () => {
    const legacy = RuntimeConfigSchema.parse({
      courseAgentSessionLimitDollars: 0.5,
      courseAgentWeeklyLimitDollars: 4,
    });
    expect(legacy.courseAgentPlans).toEqual([
      { id: 'free', name: 'Free', sessionLimitDollars: 0.5, weeklyLimitDollars: 4 },
    ]);

    const invalidPlans = [
      TEST_PLANS[0],
      { ...TEST_PLANS[1], sessionLimitDollars: 4, weeklyLimitDollars: 10 },
    ];
    expect(RuntimeConfigSchema.safeParse({ courseAgentPlans: invalidPlans }).success).toBe(false);
  });
});

describe('Course agent subscriptions', { concurrent: false }, () => {
  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(helperDb.after);

  test('resets usage on confirmed upgrades and preserves usage on replays and downgrades', async () => {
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
    await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_usage_1' });

    await withConfig(
      { stripeSecretKey: 'sk_test_fake', courseAgentPlans: TEST_PLANS },
      async () => {
        const sync = stubStripeSubscriptionRetrieve();

        // gpt-6-luna output costs $0.50/M tokens: 4M tokens = $2 (100% of Free 5-hour limit).
        expect(
          await recordCourseAgentUsageReport(
            conversation.agent_conversation_id,
            usageReport(4_000_000),
          ),
        ).toMatchObject({ status: 'limited' });

        const proSub = makeStripeSubscription({
          id: 'sub_usage_1',
          customerId: 'cus_usage_1',
          userId: user.id,
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
        });

        // Unconfirmed upgrade must not grant Pro or reset usage.
        await sync({ ...proSub, latest_invoice: { status: 'open' } as Stripe.Invoice });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBe(1);

        // Confirmed Free -> Pro resets usage to 0% and unblocks immediately.
        await sync(proSub);
        expect(
          await recordCourseAgentUsageReport(conversation.agent_conversation_id, usageReport()),
        ).toEqual({
          status: 'allowed',
        });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBe(0);

        // Spend $5 on Pro (50% of $10 limit); replaying sync must not reset usage again.
        await recordCourseAgentUsageReport(
          conversation.agent_conversation_id,
          usageReport(10_000_000),
        );
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.5, 5);
        await sync(proSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.5, 5);

        // Confirmed Pro -> Max resets usage to 0% and raises session limit to $40.
        const maxSub = makeStripeSubscription({
          id: 'sub_usage_1',
          customerId: 'cus_usage_1',
          userId: user.id,
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
        });
        await sync({ ...maxSub, status: 'past_due' });
        expect((await selectOptionalLiveCourseAgentSubscriptionForUser(user.id))?.plan_id).toBe(
          'pro',
        );
        await sync(maxSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBe(0);

        // Spend $8 on Max (20% of $40); downgrading Max -> Pro preserves spend ($8 / $10 = 80%).
        await recordCourseAgentUsageReport(
          conversation.agent_conversation_id,
          usageReport(16_000_000),
        );
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.2, 5);
        await sync(proSub);
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.8, 5);
      },
    );
  });

  test('keeps limits during past_due and drops to Free on expiry or cancellation', async () => {
    const user = await getOrCreateUser({
      uid: 'scout-sub-expiry@example.com',
      name: 'Scout Expiry User',
      uin: 'scout-sub-expiry',
      email: 'scout-sub-expiry@example.com',
    });
    const conversation = await insertCourseAgentConversation({
      course_id: '1',
      user_id: user.id,
      agent_conversation_id: crypto.randomUUID(),
      title: 'Expiry test',
    });
    await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_expiry_1' });

    await withConfig(
      { stripeSecretKey: 'sk_test_fake', courseAgentPlans: TEST_PLANS },
      async () => {
        const sync = stubStripeSubscriptionRetrieve();
        const proSub = makeStripeSubscription({
          id: 'sub_expiry_1',
          customerId: 'cus_expiry_1',
          userId: user.id,
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
        });
        await sync(proSub);

        // Spend $4 (40% of Pro's $10 limit, 200% of Free's $2 limit).
        await recordCourseAgentUsageReport(
          conversation.agent_conversation_id,
          usageReport(8_000_000),
        );
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.4, 5);

        // past_due retains Pro limits while payment retries.
        await sync({ ...proSub, status: 'past_due' });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(0.4, 5);

        // Past access_ends_at falls back to Free even before Stripe sends the terminal canceled event.
        await sync({ ...proSub, cancel_at: Math.floor(Date.now() / 1000) - 60 });
        expect((await selectCourseAgentUsageLimits(user.id))[0].used).toBeCloseTo(2, 5);

        // Terminal cancellation removes the live subscription and enforces Free limits.
        await sync({ ...proSub, status: 'canceled' });
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();
        expect(
          await recordCourseAgentUsageReport(conversation.agent_conversation_id, usageReport()),
        ).toMatchObject({ status: 'limited' });
      },
    );
  });

  test('enforces ownership, idempotent sync with audit events, and replacement', async () => {
    const user = await getOrCreateUser({
      uid: 'scout-sub-sync@example.com',
      name: 'Scout Sync User',
      uin: 'scout-sub-sync',
      email: 'scout-sub-sync@example.com',
    });
    await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_sync_1' });

    await withConfig(
      { stripeSecretKey: 'sk_test_fake', courseAgentPlans: TEST_PLANS },
      async () => {
        const sync = stubStripeSubscriptionRetrieve();

        // Non-Scout subscriptions and foreign customer IDs are ignored.
        await sync(
          makeStripeSubscription({
            id: 'sub_unrelated',
            customerId: 'cus_sync_1',
            userId: user.id,
            productId: 'prod_other',
            priceId: 'price_other',
            metadataType: null,
          }),
        );
        await sync(
          makeStripeSubscription({
            id: 'sub_foreign_customer',
            customerId: 'cus_someone_else',
            userId: user.id,
            productId: PRO_PRODUCT_ID,
            priceId: PRO_PRICE_ID,
          }),
        );
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toBeNull();

        // Valid Scout subscription writes one row and one audit event; re-syncing unchanged data is a no-op.
        const firstSub = makeStripeSubscription({
          id: 'sub_sync_1',
          customerId: 'cus_sync_1',
          userId: user.id,
          productId: PRO_PRODUCT_ID,
          priceId: PRO_PRICE_ID,
        });
        await sync(firstSub);
        await sync(firstSub);

        const active = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        assert.isNotNull(active);
        expect(active.plan_id).toBe('pro');

        const auditEvents = await queryRows(
          sql.subscription_audit_events,
          { user_id: user.id },
          AuditEventSchema,
        );
        expect(auditEvents).toHaveLength(1);
        expect(auditEvents[0].action).toBe('insert');

        // Replacing a canceled subscription leaves only the replacement active.
        await sync({ ...firstSub, status: 'canceled' });
        const replacement = makeStripeSubscription({
          id: 'sub_sync_2',
          customerId: 'cus_sync_1',
          userId: user.id,
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
        });
        await sync(replacement);
        expect(await selectOptionalLiveCourseAgentSubscriptionForUser(user.id)).toMatchObject({
          stripe_subscription_id: replacement.id,
          plan_id: 'max',
        });
      },
    );
  });

  test('computes billing capabilities for unpaid subscriptions and sales pauses', async () => {
    const user = await getOrCreateUser({
      uid: 'scout-sub-status@example.com',
      name: 'Scout Status User',
      uin: 'scout-sub-status',
      email: 'scout-sub-status@example.com',
    });
    await execute(sql.set_stripe_customer, { uid: user.id, cid: 'cus_status_1' });

    await withConfig(
      { stripeSecretKey: 'sk_test_fake', courseAgentPlans: TEST_PLANS },
      async () => {
        const sync = stubStripeSubscriptionRetrieve();
        const maxSub = makeStripeSubscription({
          id: 'sub_status_1',
          customerId: 'cus_status_1',
          userId: user.id,
          productId: MAX_PRODUCT_ID,
          priceId: MAX_PRICE_ID,
        });
        await sync(maxSub);
        const savedMax = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        assert.isNotNull(savedMax);

        // During a sales pause (enabled=false), active subscribers can still view status, cancel, and manage billing.
        const paused = await getCourseAgentBillingStatus({
          subscription: savedMax,
          customerId: 'cus_status_1',
          enabled: false,
          view: 'status',
        });
        expect(paused).toMatchObject({
          currentPlanId: 'max',
          canChangePlan: true,
          canUpgrade: false,
          canManageSubscription: true,
        });

        // Unpaid subscriptions drop to Free limits while keeping billing portal access.
        await sync({ ...maxSub, status: 'unpaid' });
        const savedUnpaid = await selectOptionalLiveCourseAgentSubscriptionForUser(user.id);
        assert.isNotNull(savedUnpaid);
        const unpaid = await getCourseAgentBillingStatus({
          subscription: savedUnpaid,
          customerId: 'cus_status_1',
          enabled: true,
          view: 'status',
        });
        expect(unpaid).toMatchObject({
          currentPlanId: 'free',
          canUpgrade: false,
          canManageSubscription: true,
          subscription: { status: 'unpaid' },
        });
      },
    );
  });
});
