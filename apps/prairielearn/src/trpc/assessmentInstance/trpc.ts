import { createExpressMiddleware } from '@trpc/server/adapters/express';

import { MAX_SUBMISSION_BODY_BYTES } from '../../lib/question-submission.js';
import { handleTrpcError } from '../../lib/trpc.js';

import { examGraceRouter } from './exam-grace.js';
import { createContext, t } from './init.js';

const assessmentInstanceRouter = t.router({ examGrace: examGraceRouter });
export type AssessmentInstanceRouter = typeof assessmentInstanceRouter;

export const assessmentInstanceTrpcRouter = createExpressMiddleware({
  router: assessmentInstanceRouter,
  createContext,
  onError: handleTrpcError,
  maxBodySize: MAX_SUBMISSION_BODY_BYTES,
});
