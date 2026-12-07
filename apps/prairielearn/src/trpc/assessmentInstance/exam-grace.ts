import { TRPCError } from '@trpc/server';
import type { Request } from 'express';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { callRow } from '@prairielearn/postgres';
import { throwAppError } from '@prairielearn/trpc/server';
import { IdSchema } from '@prairielearn/zod';

import { checkPlanGrantsForQuestion } from '../../ee/lib/billing/plan-grants.js';
import { resolveModernAssessmentAccess } from '../../lib/assessment-access-control/authz.js';
import { type Question, SprocAuthzAssessmentSchema } from '../../lib/db-types.js';
import { createExamGraceContext } from '../../lib/exam-grace-context.js';
import {
  beginExamGraceSave,
  finishExamGracePeriod,
  getExamGraceStatus,
  saveExamGraceSubmission,
  saveExamGraceWorkspace,
} from '../../lib/exam-grace.js';
import { features } from '../../lib/features/index.js';
import { isEnterprise } from '../../lib/license.js';
import { SubmissionFormatError, WorkspaceSnapshotCaptureError } from '../../lib/workspace.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { getCurrentRequestDate, getRequestReceivedDate } from '../../middlewares/date.js';
import { hasCorrectAssessmentPassword } from '../../middlewares/studentAssessmentAccess.js';

import { requireAssessmentInstanceAccess, requireExamGraceCapability, t } from './init.js';

export interface ExamGraceError {
  Context: never;
  Status: never;
  BeginSave: never;
  Save: { code: 'WORKSPACE_CAPTURE_FAILED' };
  SaveWorkspace: { code: 'WORKSPACE_CAPTURE_FAILED' };
  Finish: never;
}

async function action<T>(callback: () => Promise<T>): Promise<T> {
  try {
    return await callback();
  } catch (err) {
    if (err instanceof WorkspaceSnapshotCaptureError) {
      throwAppError<ExamGraceError['Save' | 'SaveWorkspace']>({
        code: 'WORKSPACE_CAPTURE_FAILED',
        message: err.message,
      });
    }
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

function requireAssessmentPassword(req: Request, password: string | null) {
  if (!hasCorrectAssessmentPassword(req, password)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'The current assessment password is required',
    });
  }
}

const context = t.procedure
  .use(async ({ ctx, next }) => {
    if (
      !(await features.enabled('exam-grace-period', {
        institution_id: ctx.course.institution_id,
        course_id: ctx.course.id,
        course_instance_id: ctx.courseInstance.id,
        user_id: ctx.user.id,
      }))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Exam grace periods are not available' });
    }
    return next();
  })
  .use(requireAssessmentInstanceAccess)
  .query(async ({ ctx }) =>
    action(async () => {
      const grant = await createExamGraceContext(ctx.assessmentInstanceLocals);
      if (!grant) throw new TRPCError({ code: 'FORBIDDEN', message: 'No timed exam is available' });
      if (grant.canSave) {
        requireAssessmentPassword(ctx.req, ctx.assessmentInstanceLocals.authz_result.password);
      }
      return grant;
    }),
  );

// The signed capability and fresh ownership checks permit only this expiry-specific workflow.
const graceProcedure = t.procedure
  .input(z.object({ token: z.string() }))
  .use(requireExamGraceCapability);

const status = graceProcedure.query(async ({ ctx }) =>
  getExamGraceStatus(ctx.grace, getCurrentRequestDate(ctx.locals)),
);

const graceSaveProcedure = graceProcedure.use(async ({ ctx, next }) => {
  if (!ctx.grace.canSave) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This exam save is no longer available' });
  }
  // The original access window can require a password even when the current window is read-only.
  const { assessment, issuedAt, mode } = ctx.grace;
  const authzData = { ...ctx.locals.authz_data, mode };
  const access = assessment.modern_access_control
    ? await resolveModernAssessmentAccess({
        assessment,
        userId: ctx.grace.userId,
        courseInstance: ctx.courseInstance,
        authzData,
        reqDate: issuedAt,
      })
    : await callRow(
        'authz_assessment',
        [assessment.id, authzData, issuedAt],
        SprocAuthzAssessmentSchema.pick({ active: true, password: true }),
      );
  if (!access.active) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This exam save is no longer available' });
  }
  requireAssessmentPassword(ctx.req, access.password);
  return next({
    ctx: {
      grace: {
        ...ctx.grace,
        hasQuestionPlanGrants: async (question: Question) =>
          !isEnterprise() || (await checkPlanGrantsForQuestion(ctx.locals, question)),
      },
    },
  });
});

const beginSave = graceSaveProcedure
  .input(z.object({ variantId: IdSchema, saveId: z.uuid().optional() }))
  .mutation(async ({ input, ctx }) =>
    action(() =>
      beginExamGraceSave({
        context: ctx.grace,
        variantId: input.variantId,
        saveId: input.saveId,
        receivedAt: getRequestReceivedDate(ctx.locals),
        now: () => getCurrentRequestDate(ctx.locals),
      }),
    ),
  );

const save = graceSaveProcedure
  .input(
    z.object({
      saveId: z.uuid(),
      formData: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
    }),
  )
  .mutation(async ({ input, ctx }) =>
    action(async () => {
      const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
      return await saveExamGraceSubmission({
        context: ctx.grace,
        saveId: input.saveId,
        formData: input.formData,
        now: () => getCurrentRequestDate(ctx.locals),
        clientFingerprintId,
        course: ctx.course,
      });
    }),
  );

const saveWorkspace = graceSaveProcedure
  .input(z.object({ saveId: z.uuid() }))
  .mutation(async ({ input, ctx }) =>
    action(async () => {
      const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
      return await saveExamGraceWorkspace({
        context: ctx.grace,
        saveId: input.saveId,
        now: () => getCurrentRequestDate(ctx.locals),
        clientFingerprintId,
        course: ctx.course,
      });
    }),
  );

const finish = graceProcedure.mutation(async ({ ctx }) =>
  action(async () => {
    const clientFingerprintId = await getClientFingerprintId(ctx.req, ctx.res);
    return await finishExamGracePeriod({
      context: ctx.grace,
      now: () => getCurrentRequestDate(ctx.locals),
      clientFingerprintId,
    });
  }),
);

export const examGraceRouter = t.router({
  context,
  status,
  beginSave,
  save,
  saveWorkspace,
  finish,
});
