import { createExpressMiddleware } from '@trpc/server/adapters/express';

import { MAX_SUBMISSION_BODY_BYTES } from '../../lib/question-submission.js';
import { handleTrpcError } from '../../lib/trpc.js';

import { createContext, t } from './init.js';
import { submissionGraceRouter } from './submission-grace.js';

const assessmentInstanceRouter = t.router({ submissionGrace: submissionGraceRouter });
export type AssessmentInstanceRouter = typeof assessmentInstanceRouter;

export const assessmentInstanceTrpcRouter = createExpressMiddleware({
  router: assessmentInstanceRouter,
  createContext,
  onError: handleTrpcError,
  maxBodySize: MAX_SUBMISSION_BODY_BYTES,
});
