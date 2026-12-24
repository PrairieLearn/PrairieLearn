import express, { type Request, Router } from 'express';
import asyncHandler from 'express-async-handler';
import type Stripe from 'stripe';

import * as error from '@prairielearn/error';
import { runInTransactionAsync } from '@prairielearn/postgres';

import { config } from '../../../lib/config.js';
import { tryWithKeyRing } from '../../../lib/key-ring.js';
import { selectInstitutionForCourseInstance } from '../../../models/institution.js';
import { clearStripeProductCache, getStripeClient } from '../../lib/billing/stripe.js';
import {
  COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE,
  syncStripeCourseAgentSubscription,
} from '../../lib/course-agent/subscriptions.js';
import {
  getCreditCheckoutSessionByStripeId,
  processCreditPurchase,
} from '../../models/ai-grading-credit-checkout-sessions.js';
import { ensurePlanGrant } from '../../models/plan-grants.js';
import {
  getStripeCheckoutSessionByStripeObjectId,
  markStripeCheckoutSessionCompleted,
  updateStripeCheckoutSessionData,
} from '../../models/stripe-checkout-sessions.js';

const router = Router({ mergeParams: true });

function constructEvent(req: Request) {
  if (!config.stripeWebhookSigningSecret) {
    throw new Error('Stripe is not configured.');
  }

  const stripe = getStripeClient();
  try {
    return tryWithKeyRing(config.stripeWebhookSigningSecret, (secret) =>
      stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'] as string, secret),
    );
  } catch (cause) {
    throw new error.HttpStatusError(
      400,
      'Stripe webhook signature could not be verified with any configured secret',
      { cause },
    );
  }
}

async function handleSessionUpdate(session: Stripe.Checkout.Session, event: Stripe.Event) {
  if (
    session.mode === 'subscription' &&
    session.metadata?.prairielearn_type === COURSE_AGENT_SUBSCRIPTION_METADATA_TYPE
  ) {
    await handleCourseAgentSubscriptionSessionUpdate(session, event);
    return;
  }

  if (session.payment_status !== 'paid') return;

  if (session.metadata?.prairielearn_type === 'ai_grading_credits') {
    await handleAiGradingCreditSessionUpdate(session);
    return;
  }

  await handlePlanGrantSessionUpdate(session);
}

async function handleCourseAgentSubscriptionSessionUpdate(
  session: Stripe.Checkout.Session,
  event: Stripe.Event,
) {
  if (!session.subscription) return;
  await syncStripeCourseAgentSubscription({
    context: { source: 'stripe_webhook', stripe_event_id: event.id, stripe_event_type: event.type },
    subscriptionId:
      typeof session.subscription === 'string' ? session.subscription : session.subscription.id,
    agentUserId: session.metadata?.prairielearn_user_id ?? null,
  });
}

async function handleAiGradingCreditSessionUpdate(session: Stripe.Checkout.Session) {
  const localSession = await getCreditCheckoutSessionByStripeId(session.id);

  if (!localSession) {
    // Unknown session — likely created by a different PrairieLearn instance.
    return;
  }

  if (localSession.credits_added) {
    // Already processed.
    return;
  }

  await processCreditPurchase({ localSession, stripeSession: session });
}

async function handlePlanGrantSessionUpdate(session: Stripe.Checkout.Session) {
  const localSession = await getStripeCheckoutSessionByStripeObjectId(session.id);

  if (!localSession) {
    // We got a webhook for a session that we don't know about. It was likely
    // created by a different PrairieLearn instance, so we can safely ignore.
    return;
  }

  if (localSession.plan_grants_created) {
    // We already handled the results from this session, so we don't have to
    // do anything else.
    return;
  }

  const course_instance_id = localSession.course_instance_id;
  if (!course_instance_id) {
    throw new Error('Stripe checkout session missing course_instance_id');
  }

  const subject_user_id = localSession.subject_user_id;
  if (!subject_user_id) {
    throw new Error('Stripe checkout session missing subject_user_id');
  }

  const institution = await selectInstitutionForCourseInstance({ course_instance_id });

  await runInTransactionAsync(async () => {
    for (const planName of localSession.plan_names) {
      await ensurePlanGrant({
        plan_grant: {
          plan_name: planName,
          type: 'stripe',
          institution_id: institution.id,
          course_instance_id,
          user_id: subject_user_id,
        },
        authn_user_id: localSession.agent_user_id,
      });
    }

    await updateStripeCheckoutSessionData({
      stripe_object_id: session.id,
      data: session,
    });
    await markStripeCheckoutSessionCompleted(session.id);
  });
}

router.post(
  '/',
  express.raw({ type: 'application/json' }),
  asyncHandler(async (req, res) => {
    const event = constructEvent(req);

    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded'
    ) {
      const session = event.data.object;
      await handleSessionUpdate(session, event);
    } else if (
      event.type === 'customer.subscription.created' ||
      event.type === 'customer.subscription.updated' ||
      event.type === 'customer.subscription.deleted'
    ) {
      await syncStripeCourseAgentSubscription({
        subscriptionId: event.data.object.id,
        context: {
          source: 'stripe_webhook',
          stripe_event_id: event.id,
          stripe_event_type: event.type,
        },
      });
    } else if (event.type === 'invoice.paid') {
      const invoice = event.data.object;
      const subscription =
        invoice.parent?.subscription_details?.subscription ??
        ('subscription' in invoice && typeof invoice.subscription === 'string'
          ? invoice.subscription
          : null);
      if (subscription) {
        await syncStripeCourseAgentSubscription({
          subscriptionId: typeof subscription === 'string' ? subscription : subscription.id,
          context: {
            source: 'stripe_webhook',
            stripe_event_id: event.id,
            stripe_event_type: event.type,
          },
        });
      }
    } else if (event.type === 'product.updated') {
      const product = event.data.object;
      const productId = product.id;
      await clearStripeProductCache(productId);
    } else if (event.type === 'price.updated') {
      const price = event.data.object;
      const productId = typeof price.product === 'string' ? price.product : price.product.id;
      await clearStripeProductCache(productId);
    }

    res.sendStatus(204);
  }),
);

export default router;
