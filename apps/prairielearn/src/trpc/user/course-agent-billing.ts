import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';

import {
  changeScoutRenewal,
  courseAgentSubscriptionsEnabled,
  createCourseAgentCheckoutSession,
  createCourseAgentPortalSession,
  getCourseAgentBillingStatus,
} from '../../ee/lib/course-agent/subscriptions.js';
import {
  CourseAgentUsageLimitSchema,
  selectCourseAgentUsageLimits,
} from '../../ee/lib/course-agent/usage.js';
import { selectOptionalLiveCourseAgentSubscriptionForUser } from '../../ee/models/course-agent-subscription.js';
import { ipToMode } from '../../lib/exam-mode.js';
import { isEnterprise } from '../../lib/license.js';
import { getCanonicalHost } from '../../lib/url.js';

import { requireAuthenticatedUser, t } from './init.js';

export interface CourseAgentBillingError {
  Status: never;
  Details: never;
  Catalog: never;
  CreateCheckout: never;
  CreatePortalSession: never;
  ChangeRenewal: never;
}

const BillingPlanOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  unitAmountCents: z.number(),
  interval: z.string(),
});

const BillingStatusOutputSchema = z.object({
  billing: z.object({
    currentPlanId: z.string(),
    currentPlanName: z.string(),
    subscription: z
      .object({
        planId: z.string(),
        planName: z.string(),
        status: z.string(),
        currentPeriodEnd: z.date().nullable(),
        cancelAtPeriodEnd: z.boolean(),
        unitAmountCents: z.number().nullable(),
        interval: z.string().nullable(),
      })
      .nullable(),
    plans: z.array(BillingPlanOptionSchema),
    canManageSubscription: z.boolean(),
    canUpgrade: z.boolean(),
    canChangePlan: z.boolean(),
    scheduledPlanName: z.string().nullable(),
    scheduledPlanId: z.string().nullable(),
    changeVersion: z.string().nullable(),
  }),
  limits: z.array(CourseAgentUsageLimitSchema),
});

const requireCourseAgentBilling = requireAuthenticatedUser.unstable_pipe(async (opts) => {
  if (!isEnterprise()) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout billing is not available.' });
  }
  const mode = await ipToMode({
    ip: opts.ctx.req.ip,
    date: opts.ctx.locals.req_date,
    authn_user_id: opts.ctx.authn_user.id,
  });
  if (mode !== 'Public') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Scout billing is not available in exam mode.',
    });
  }
  return opts.next();
});

const billingProcedure = t.procedure.use(requireCourseAgentBilling);

function rethrowBillingError(err: unknown): never {
  if (err instanceof HttpStatusError) {
    throw new TRPCError({
      code: err.status === 400 ? 'BAD_REQUEST' : 'FORBIDDEN',
      message: err.message,
      cause: err,
    });
  }
  throw err;
}

function billingStatus(view: 'status' | 'details' | 'catalog') {
  // The authenticated user owns their subscription, so no course permission applies.
  // oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
  return billingProcedure.output(BillingStatusOutputSchema).query(async ({ ctx }) => {
    const user_id = ctx.authn_user.id;
    const [enabled, subscription] = await Promise.all([
      courseAgentSubscriptionsEnabled({ institution_id: ctx.authn_user.institution_id, user_id }),
      selectOptionalLiveCourseAgentSubscriptionForUser(user_id),
    ]);
    if (!enabled && !subscription) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout subscriptions are not enabled.' });
    }
    const billing = await getCourseAgentBillingStatus({
      subscription,
      customerId: ctx.authn_user.stripe_customer_id,
      enabled,
      view,
    });
    const limits = view === 'details' ? await selectCourseAgentUsageLimits(user_id) : [];
    return { billing, limits };
  });
}

// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const createCheckout = billingProcedure
  .input(
    z.object({
      planId: z.string().min(1),
      returnPath: z.string().max(2048).optional(),
    }),
  )
  .output(z.object({ url: z.string() }))
  .mutation(async ({ ctx, input }) => {
    const enabled = await courseAgentSubscriptionsEnabled({
      institution_id: ctx.authn_user.institution_id,
      user_id: ctx.authn_user.id,
    });
    if (!enabled) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout subscriptions are not enabled.' });
    }
    try {
      return await createCourseAgentCheckoutSession({
        user: ctx.authn_user,
        planId: input.planId,
        host: getCanonicalHost(ctx.req),
        returnPath: input.returnPath,
      });
    } catch (err) {
      rethrowBillingError(err);
    }
  });

// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const createPortalSession = billingProcedure
  .input(
    z.object({
      returnPath: z.string().max(2048).optional(),
      targetPlanId: z.string().min(1).optional(),
    }),
  )
  .output(z.object({ url: z.string() }))
  .mutation(async ({ ctx, input }) => {
    if (input.targetPlanId) {
      const enabled = await courseAgentSubscriptionsEnabled({
        institution_id: ctx.authn_user.institution_id,
        user_id: ctx.authn_user.id,
      });
      if (!enabled) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout subscriptions are not enabled.' });
      }
    }
    try {
      return await createCourseAgentPortalSession({
        user: ctx.authn_user,
        host: getCanonicalHost(ctx.req),
        returnPath: input.returnPath,
        targetPlanId: input.targetPlanId,
      });
    } catch (err) {
      rethrowBillingError(err);
    }
  });

// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const changeRenewal = billingProcedure
  .input(
    z.object({
      targetPlanId: z.string().min(1),
      version: z.string().length(64),
      amount: z.number().int().nonnegative(),
    }),
  )
  .mutation(async ({ ctx, input }) => {
    const user = ctx.authn_user;
    if (
      input.targetPlanId !== 'free' &&
      !(await courseAgentSubscriptionsEnabled({
        user_id: user.id,
        institution_id: user.institution_id,
      }))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout subscriptions are not enabled.' });
    }
    try {
      await changeScoutRenewal({ user, ...input });
    } catch (err) {
      rethrowBillingError(err);
    }
  });

export const courseAgentBillingRouter = t.router({
  changeRenewal,
  status: billingStatus('status'),
  details: billingStatus('details'),
  catalog: billingStatus('catalog'),
  createCheckout,
  createPortalSession,
});
