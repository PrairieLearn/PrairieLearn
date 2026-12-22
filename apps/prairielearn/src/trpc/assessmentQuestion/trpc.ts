import { createExpressMiddleware } from '@trpc/server/adapters/express';

import { handleTrpcError } from '../../lib/trpc.js';

import { createContext, t } from './init.js';
import { manualGradingDraftsRouter } from './manual-grading-drafts.js';
import { manualGradingRouter } from './manual-grading.js';
import { submissionFileAnnotationsRouter } from './submission-file-annotations.js';

const assessmentQuestionRouter = t.router({
  manualGrading: manualGradingRouter,
  manualGradingDrafts: manualGradingDraftsRouter,
  submissionFileAnnotations: submissionFileAnnotationsRouter,
});

export type AssessmentQuestionRouter = typeof assessmentQuestionRouter;

export const assessmentQuestionTrpcRouter = createExpressMiddleware({
  router: assessmentQuestionRouter,
  createContext,
  onError: handleTrpcError,
});
