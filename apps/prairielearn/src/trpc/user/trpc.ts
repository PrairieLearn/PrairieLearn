import { createExpressMiddleware } from '@trpc/server/adapters/express';

import { handleTrpcError } from '../../lib/trpc.js';

import { courseAgentBillingRouter } from './course-agent-billing.js';
import { createContext, t } from './init.js';
import { userSettingsRouter } from './user-settings.js';

const userRouter = t.router({
  courseAgentBilling: courseAgentBillingRouter,
  settings: userSettingsRouter,
});

export type UserRouter = typeof userRouter;

export const userTrpcRouter = createExpressMiddleware({
  router: userRouter,
  createContext,
  onError: handleTrpcError,
});
