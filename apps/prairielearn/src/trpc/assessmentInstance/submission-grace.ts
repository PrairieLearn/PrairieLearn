import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { isEnterprise } from '../../lib/license.js';
import { isSubmissionGraceEnabled } from '../../lib/submission-grace-context.js';
import {
  finishSubmissionGracePeriod,
  getSubmissionGraceStatus,
  saveSubmissionDuringGracePeriod,
} from '../../lib/submission-grace.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate, getRequestReceivedDate } from '../../middlewares/date.js';

import { requireAssessmentPassword, requireSubmissionGraceAccess, t } from './init.js';

const graceProcedure = t.procedure
  .use(async ({ ctx, next }) => {
    if (!(await isSubmissionGraceEnabled(ctx.locals))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Submission grace periods are not available',
      });
    }
    return next();
  })
  .use(requireSubmissionGraceAccess);

const status = graceProcedure.query(({ ctx }) =>
  ctx.grace.deadline === null
    ? { phase: 'untimed' as const }
    : getSubmissionGraceStatus(ctx.grace, getCurrentRequestDate(ctx.locals)),
);

const save = graceProcedure
  .input(
    z.object({
      deadline: z.iso.datetime(),
      variantId: IdSchema,
      saveId: z.uuid(),
      // A workspace tab has no question form. Preserve the latest submitted form answer.
      formData: z.record(z.string(), z.union([z.string(), z.array(z.string())])).nullable(),
    }),
  )
  .mutation(async ({ input, ctx }) => {
    if (ctx.grace.deadline === null || input.deadline !== ctx.grace.deadline.toISOString()) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'The exam deadline has changed' });
    }
    requireAssessmentPassword(ctx.req, ctx.grace.password);
    const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
    return await saveSubmissionDuringGracePeriod({
      context: {
        ...ctx.grace,
        hasQuestionPlanGrants: async (question) =>
          !isEnterprise() || (await checkPlanGrantsForQuestion(ctx.locals, question)),
      },
      variantId: input.variantId,
      gracePeriodSaveUuid: input.saveId,
      formData: input.formData,
      requestStartedAt: getRequestReceivedDate(ctx.locals),
      // req_date is recorded after the JSON body is parsed and before the access checks.
      bodyParsedAt: ctx.locals.req_date,
      clientFingerprintId,
      course: ctx.locals.course,
    });
  });

const finish = graceProcedure.mutation(async ({ ctx }) => {
  if (ctx.grace.deadline === null) return { status: 'untimed' as const };
  const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
  return await finishSubmissionGracePeriod({
    context: ctx.grace,
    now: () => getCurrentRequestDate(ctx.locals),
    clientFingerprintId,
  });
});

export const submissionGraceRouter = t.router({ status, save, finish });
