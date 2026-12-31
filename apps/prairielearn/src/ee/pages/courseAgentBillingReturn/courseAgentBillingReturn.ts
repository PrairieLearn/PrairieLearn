import { Router } from 'express';
import { z } from 'zod';

import { parseRequestQuery } from '@prairielearn/zod';

import { UserSchema } from '../../../lib/db-types.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import {
  appendScoutUpgradedParam,
  sanitizeCourseAgentReturnPath,
  syncStripeCheckoutSessionForUser,
  syncStripeSubscriptionForUser,
} from '../../lib/course-agent/subscriptions.js';

const router = Router();

const ReturnQuerySchema = z.object({
  session_id: z.string().min(1).optional(),
  subscription_id: z.string().min(1).optional(),
  manage: z.literal('1').optional(),
  return_to: z.string().max(2048).optional(),
});

router.get(
  '/',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const query = parseRequestQuery(req, ReturnQuerySchema);
    const authnUser = UserSchema.parse(res.locals.authn_user);
    const returnPath = sanitizeCourseAgentReturnPath(query.return_to);

    let upgraded = false;
    if (query.session_id) {
      const result = await syncStripeCheckoutSessionForUser({
        user: authnUser,
        sessionId: query.session_id,
      });
      upgraded = result.upgraded;
    } else if (query.subscription_id) {
      const result = await syncStripeSubscriptionForUser({
        user: authnUser,
        subscriptionId: query.subscription_id,
      });
      upgraded = !query.manage && result.upgraded;
    }

    if (
      upgraded &&
      (returnPath.startsWith('/pl/course/') || returnPath.startsWith('/pl/course_instance/'))
    ) {
      req.session.course_agent_panel_open = true;
    }

    res.redirect(upgraded ? appendScoutUpgradedParam(returnPath) : returnPath);
  }),
);

export default router;
