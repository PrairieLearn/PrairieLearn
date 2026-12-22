import { TRPCError } from '@trpc/server';
import { Router } from 'express';
import { z } from 'zod';

import { AugmentedError, HttpStatusError } from '@prairielearn/error';
import {
  getCounter,
  getHistogram,
  instrumentedWithMetrics,
  metrics,
} from '@prairielearn/opentelemetry';
import { runInTransactionAsync } from '@prairielearn/postgres';
import { sanitizeObject } from '@prairielearn/sanitize';
import { IdSchema, JsonFromStringSchema, parseRequestBody } from '@prairielearn/zod';

import { features } from '../../lib/features/index.js';
import { insertParsedSubmission, parseSubmission } from '../../lib/grading.js';
import { parseSubmissionBody } from '../../lib/question-submission.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { canCollectUnsavedSubmissions } from '../../lib/unsaved-submissions.js';
import { getClientFingerprintId } from '../../middlewares/clientFingerprint.js';
import { selectAndAuthzInstanceQuestion } from '../../middlewares/selectAndAuthzInstanceQuestion.js';
import {
  deleteUnsavedSubmission,
  deleteUnsavedSubmissionRevision,
  selectOptionalUnsavedSubmission,
  selectOptionalUnsavedSubmissionMetadata,
  upsertUnsavedSubmission,
} from '../../models/unsaved-submission.js';
import { lockVariant, selectAndAuthzVariant } from '../../models/variant.js';

import { requireInstanceQuestionEdit, t } from './init.js';

/** @knipignore */
export interface UnsavedSubmissionsError {
  upsert: never;
  restore: never;
  dismiss: never;
}

const meter = metrics.getMeter('prairielearn');
const SubmissionSchema = z.object({
  variant_id: IdSchema,
  submitted_answer: z.record(z.string(), z.unknown()),
});
const CalculationSubmissionSchema = JsonFromStringSchema.pipe(
  z.object({
    variant: z.object({ id: IdSchema }),
    submittedAnswer: SubmissionSchema.shape.submitted_answer,
  }),
).transform(({ variant, submittedAnswer }) => ({
  variant_id: variant.id,
  submitted_answer: submittedAnswer,
}));

// Student ownership is checked by the instance-question permission middleware.
// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const upsert = t.procedure
  .use(requireInstanceQuestionEdit)
  .input(
    z.object({
      uuid: z.uuid(),
      formData: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
    }),
  )
  .mutation(async ({ input, ctx }) => {
    if (
      !canCollectUnsavedSubmissions(ctx.locals) ||
      !(await features.enabledFromLocals('unsaved-submissions-collection', ctx.locals))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Unsaved submissions are not available' });
    }

    const parsed =
      ctx.question.type === 'Freeform'
        ? SubmissionSchema.safeParse(parseSubmissionBody(input.formData, ctx.question.type))
        : CalculationSubmissionSchema.safeParse(input.formData.postData);
    if (!parsed.success) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid submission data' });
    }
    const { variant_id, submitted_answer } = parsed.data;
    const variant = await selectAndAuthzVariant({
      unsafe_variant_id: variant_id,
      variant_course: ctx.course,
      question_id: ctx.question.id,
      course_instance_id: ctx.course_instance.id,
      instance_question_id: ctx.instance_question.id,
      authz_data: ctx.locals.authz_data,
      authn_user: ctx.authn_user,
      user: ctx.user,
      is_administrator: ctx.locals.is_administrator,
    });
    if (!variant.open || variant.broken_at !== null) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Variant is not open' });
    }

    getHistogram(meter, 'unsaved_submissions.payload_bytes', { unit: 'By' }).record(
      Buffer.byteLength(JSON.stringify(submitted_answer)),
    );
    const saved = await instrumentedWithMetrics(meter, 'unsaved_submissions.capture', () =>
      upsertUnsavedSubmission({
        variant_id: variant.id,
        instance_question_id: ctx.instance_question.id,
        user_id: ctx.user.id,
        credit: ctx.authz_result.credit,
        raw_submitted_answer: sanitizeObject(submitted_answer),
        uuid: input.uuid,
      }),
    );
    getCounter(meter, 'unsaved_submissions.captures').add(1, { saved });
    return { saved };
  });

const recoveryProcedure = t.procedure
  .use(requireInstanceQuestionEdit)
  .use(async ({ ctx, next }) => {
    if (
      !canCollectUnsavedSubmissions(ctx.locals) ||
      !(await features.enabledFromLocals('unsaved-submissions-ui', ctx.locals))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Unsaved submissions are not available' });
    }
    return next();
  });

const RecoveryInputSchema = z.object({ variant_id: IdSchema, revision: z.string() });

function draftChangedError() {
  return new TRPCError({
    code: 'CONFLICT',
    message: 'Your unsaved work has changed. Reload the page to review the latest draft.',
  });
}

// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const restore = recoveryProcedure.input(RecoveryInputSchema).mutation(async ({ input, ctx }) => {
  const draftKey = {
    instance_question_id: ctx.instance_question.id,
    user_id: ctx.user.id,
    variant_id: input.variant_id,
  };
  const draft = await selectOptionalUnsavedSubmission(draftKey);
  if (!draft) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Unsaved submission is no longer available',
    });
  }
  if (draft.revision !== input.revision) throw draftChangedError();

  const variant = await selectAndAuthzVariant({
    unsafe_variant_id: draft.variant_id,
    variant_course: ctx.course,
    question_id: ctx.question.id,
    course_instance_id: ctx.course_instance.id,
    instance_question_id: ctx.instance_question.id,
    authz_data: ctx.locals.authz_data,
    authn_user: ctx.authn_user,
    user: ctx.user,
    is_administrator: ctx.locals.is_administrator,
  });
  if (!variant.open || variant.broken_at !== null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Variant is not open' });
  }
  const parsed = await parseSubmission(
    {
      variant_id: variant.id,
      user_id: ctx.user.id,
      auth_user_id: ctx.authn_user.id,
      submitted_answer: draft.raw_submitted_answer,
      mode: ctx.locals.authz_data.mode,
      client_fingerprint_id: await getClientFingerprintId(ctx.req, ctx.res),
    },
    variant,
    ctx.question,
    ctx.course,
  );
  if (parsed.workspaceFilesUnavailable) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Could not read your workspace files. Your draft has been kept. Try again when your workspace is ready.',
    });
  }
  if (parsed.broken) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'A question error prevented restoring your answers. Your draft has been kept. Please contact course staff.',
    });
  }

  try {
    await runInTransactionAsync(async () => {
      // Use the same lock order as Save. Access and the draft may have changed during parsing.
      await lockVariant({ variant_id: variant.id });
      await selectAndAuthzInstanceQuestion(ctx.req, ctx.res);
      if (!canCollectUnsavedSubmissions(ctx.locals)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can no longer save this question.',
        });
      }
      if (!(await deleteUnsavedSubmissionRevision({ ...draftKey, revision: input.revision }))) {
        throw draftChangedError();
      }
      await insertParsedSubmission({ ...parsed, credit: ctx.locals.authz_result.credit });
    });
  } catch (err) {
    if (
      (err instanceof HttpStatusError || err instanceof AugmentedError) &&
      [400, 403].includes(err.status)
    ) {
      throw new TRPCError({
        code: err.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST',
        message: err.message,
        cause: err,
      });
    }
    throw err;
  }
});

// oxlint-disable-next-line @prairielearn/require-trpc-permission-middleware
const dismiss = recoveryProcedure.input(RecoveryInputSchema).mutation(async ({ input, ctx }) => {
  const draftKey = {
    instance_question_id: ctx.instance_question.id,
    user_id: ctx.user.id,
    variant_id: input.variant_id,
  };
  if (
    !(await deleteUnsavedSubmissionRevision({ ...draftKey, revision: input.revision })) &&
    (await selectOptionalUnsavedSubmissionMetadata(draftKey))
  ) {
    throw draftChangedError();
  }
});

export const unsavedSubmissionsRouter = t.router({ upsert, restore, dismiss });

const PostBodySchema = z.object({
  uuid: z.uuid(),
});

export const unsavedSubmissionDiscardRouter = Router({ mergeParams: true });
unsavedSubmissionDiscardRouter.post(
  '/',
  typedAsyncHandler<'instance-question'>(async (req, res) => {
    const body = parseRequestBody(req, PostBodySchema);
    if (!res.locals.authz_result.authorized_edit) {
      throw new HttpStatusError(403, 'Not authorized');
    }
    if (!(await features.enabledFromLocals('unsaved-submissions-collection', res.locals))) {
      throw new HttpStatusError(403, 'Unsaved submissions are not available');
    }
    // Timer-driven navigation at expiry must retain drafts for later recovery.
    if (canCollectUnsavedSubmissions(res.locals)) {
      await deleteUnsavedSubmission({
        instance_question_id: res.locals.instance_question.id,
        user_id: res.locals.user.id,
        uuid: body.uuid,
      });
      getCounter(meter, 'unsaved_submissions.discards').add(1);
    }
    res.sendStatus(204);
  }),
);
