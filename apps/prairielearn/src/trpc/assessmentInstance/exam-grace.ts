import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { isExamGraceEnabled } from '../../lib/exam-grace-context.js';
import {
  finishExamGracePeriod,
  getExamGraceStatus,
  saveExamGraceSubmission,
} from '../../lib/exam-grace.js';
import { isEnterprise } from '../../lib/license.js';
import { SubmissionFormatError } from '../../lib/workspace.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate, getRequestReceivedDate } from '../../middlewares/date.js';

import { requireAssessmentPassword, requireExamGraceAccess, t } from './init.js';

async function action<T>(callback: () => Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (err) {
    if (err instanceof SubmissionFormatError) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: err.message, cause: err });
    }
    if (err instanceof HttpStatusError) {
      throw new TRPCError({
        code: err.status === 400 ? 'BAD_REQUEST' : err.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN',
        message: err.message,
        cause: err,
      });
    }
    throw err;
  }
}

const graceProcedure = t.procedure
  .use(async ({ ctx, next }) => {
    if (!(await isExamGraceEnabled(ctx.locals))) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Exam grace periods are not available' });
    }
    return next();
  })
  .use(requireExamGraceAccess);

const status = graceProcedure.query(({ ctx }) =>
  ctx.grace.deadline === null
    ? { phase: 'untimed' as const }
    : getExamGraceStatus(ctx.grace, getCurrentRequestDate(ctx.locals)),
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
  .mutation(async ({ input, ctx }) =>
    action(async () => {
      if (ctx.grace.deadline === null || input.deadline !== ctx.grace.deadline.toISOString()) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'The exam deadline has changed' });
      }
      requireAssessmentPassword(ctx.req, ctx.grace.password);
      const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
      return await saveExamGraceSubmission({
        context: {
          ...ctx.grace,
          hasQuestionPlanGrants: async (question) =>
            !isEnterprise() || (await checkPlanGrantsForQuestion(ctx.locals, question)),
        },
        variantId: input.variantId,
        saveId: input.saveId,
        formData: input.formData,
        receivedAt: getRequestReceivedDate(ctx.locals),
        clientFingerprintId,
        course: ctx.locals.course,
      });
    }),
  );

const finish = graceProcedure.mutation(async ({ ctx }) =>
  action(async () => {
    if (ctx.grace.deadline === null) return { status: 'untimed' as const };
    const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
    return await finishExamGracePeriod({
      context: ctx.grace,
      now: () => getCurrentRequestDate(ctx.locals),
      clientFingerprintId,
    });
  }),
);

export const examGraceRouter = t.router({ status, save, finish });
