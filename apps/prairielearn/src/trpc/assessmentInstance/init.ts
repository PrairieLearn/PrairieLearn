import { TRPCError, initTRPC } from '@trpc/server';
import type { CreateExpressContextOptions } from '@trpc/server/adapters/express';
import type { Request } from 'express';
import superjson from 'superjson';
import { z } from 'zod';

import { appErrorFormatter } from '@prairielearn/trpc/server';
import { IdSchema, parseRequestParams } from '@prairielearn/zod';

import type { ResLocalsForPage } from '../../lib/res-locals.js';
import { selectOptionalSubmissionGraceAccess } from '../../lib/submission-grace-context.js';
import { hasCorrectAssessmentPassword } from '../../middlewares/studentAssessmentAccess.js';

const ParamsSchema = z.object({ assessment_instance_id: IdSchema });

export function createContext({ req, res }: CreateExpressContextOptions) {
  const locals = res.locals as ResLocalsForPage<'course-instance'>;
  const params = parseRequestParams(req, ParamsSchema);
  return {
    req,
    res,
    locals,
    assessmentInstanceId: params.assessment_instance_id,
  };
}

type TRPCContext = ReturnType<typeof createContext>;

export const t = initTRPC.context<TRPCContext>().create({
  transformer: superjson,
  errorFormatter: appErrorFormatter,
});

export function requireAssessmentPassword(req: Request, password: string | null) {
  if (!hasCorrectAssessmentPassword(req, password)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'The current assessment password is required',
    });
  }
}

export const requireSubmissionGraceAccess = t.middleware(async ({ ctx, next }) => {
  const grace = await selectOptionalSubmissionGraceAccess(
    ctx.locals,
    ctx.assessmentInstanceId,
    ctx.req.ip,
  );
  if (!grace) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This exam saving period is no longer available',
    });
  }
  if (grace.deadline === null || ctx.locals.req_date < grace.deadline) {
    requireAssessmentPassword(ctx.req, grace.password);
  }
  return next({ ctx: { grace } });
});
