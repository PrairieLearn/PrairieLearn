import { createExpressMiddleware } from '@trpc/server/adapters/express';

import { handleTrpcError } from '../../lib/trpc.js';

import { aiGradingProvidersRouter } from './ai-grading-providers.js';
import { enrollmentsRouter } from './enrollments.js';
import { createContext, t } from './init.js';
import { instanceAdminSettingsRouter } from './instance-admin-settings.js';
import { studentLabelsRouter } from './student-labels.js';
import { studentSyncRouter } from './student-sync.js';

const courseInstanceRouter = t.router({
  aiGradingProviders: aiGradingProvidersRouter,
  enrollments: enrollmentsRouter,
  instanceAdminSettings: instanceAdminSettingsRouter,
  studentLabels: studentLabelsRouter,
  studentSync: studentSyncRouter,
});

export type CourseInstanceRouter = typeof courseInstanceRouter;

export const courseInstanceTrpcRouter = createExpressMiddleware({
  router: courseInstanceRouter,
  createContext,
  onError: handleTrpcError,
});
