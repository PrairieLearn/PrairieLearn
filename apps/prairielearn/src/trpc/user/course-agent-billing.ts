import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';

import {
  courseAgentSubscriptionsConfigured,
  courseAgentSubscriptionsEnabled,
  createCourseAgentCheckoutSession,
  createCourseAgentPortalSession,
  getCourseAgentBillingStatus,
} from '../../ee/lib/course-agent/subscriptions.js';
import {
  CourseAgentUsageLimitSchema,
  selectCourseAgentUsageLimits,
} from '../../ee/lib/course-agent/usage.js';
import { selectOptionalActiveCourseAgentSubscriptionForUser } from '../../ee/models/course-agent-subscription.js';
import { ipToMode } from '../../lib/exam-mode.js';
import { isEnterprise } from '../../lib/license.js';
import { getCanonicalHost } from '../../lib/url.js';

import { requireAuthenticatedUser, t } from './init.js';

export interface CourseAgentBillingError {
  Status: never;
  CreateCheckout: never;
  CreatePortalSession: never;
}

const BillingPlanOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  multiplier: z.number(),
  highlight: z.boolean(),
  unitAmountCents: z.number(),
  interval: z.string(),
});

const BillingStatusOutputSchema = z.object({
  billing: z.object({
    currentPlanId: z.string(),
    currentPlanName: z.string(),
    currentMultiplier: z.number(),
    hasOverride: z.boolean(),
    subscription: z
      .object({
        planId: z.string(),
        planName: z.string(),
        multiplier: z.number(),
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

// The authenticated user owns their Scout subscription, so no course resource permission applies.
// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const status = billingProcedure.output(BillingStatusOutputSchema).query(async ({ ctx }) => {
  const [enabled, existingSub] = await Promise.all([
    courseAgentSubscriptionsEnabled({
      institution_id: ctx.authn_user.institution_id,
      user_id: ctx.authn_user.id,
    }),
    selectOptionalActiveCourseAgentSubscriptionForUser(ctx.authn_user.id),
  ]);
  if (!enabled && !existingSub) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Scout subscriptions are not enabled.' });
  }
  const [billing, limits] = await Promise.all([
    getCourseAgentBillingStatus(ctx.authn_user.id),
    selectCourseAgentUsageLimits(ctx.authn_user.id),
  ]);
  return {
    billing: enabled ? billing : { ...billing, canUpgrade: false, plans: [] },
    limits,
  };
});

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
    } else if (!courseAgentSubscriptionsConfigured()) {
      const existingSub = await selectOptionalActiveCourseAgentSubscriptionForUser(
        ctx.authn_user.id,
      );
      if (!existingSub) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Scout billing is not configured.',
        });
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

export const courseAgentBillingRouter = t.router({
  status,
  createCheckout,
  createPortalSession,
});
