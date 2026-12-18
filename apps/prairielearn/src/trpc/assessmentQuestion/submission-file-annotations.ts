import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { runInTransactionAsync } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { features } from '../../lib/features/index.js';
import { type DraftChange, DraftChangeSchema } from '../../lib/manual-grading-draft.js';
import { AnnotationChangesSchema } from '../../lib/submission-file-annotations/changes.js';
import { SubmissionFileAnnotationError } from '../../lib/submission-file-annotations/error.js';
import {
  SourceSha256Schema,
  SubmissionFileAnnotationVersionSchema,
} from '../../lib/submission-files.js';
import {
  loadSubmissionFileAnnotations,
  previewRubricItemRemoval,
  removeSubmissionFileAnnotationRubricItem,
  saveSubmissionFileAnnotations,
} from '../../models/submission-file-annotation.js';

import { type createContext, requireCourseInstancePermissionEdit, t } from './init.js';
import { saveManualGradingDraft } from './manual-grading-drafts.js';

export interface SubmissionFileAnnotationsError {
  Load: never;
  Save: never;
  PreviewRubricItemRemoval: never;
  RemoveRubricItem: never;
}

function annotationError(error: unknown): never {
  if (error instanceof SubmissionFileAnnotationError) {
    throw new TRPCError({ code: error.code, message: error.message });
  }
  throw error;
}

async function saveWithGrade<T extends object>(
  ctx: ReturnType<typeof createContext>,
  submissionId: string,
  draft: DraftChange | undefined,
  saveFile: () => Promise<T>,
): Promise<T & { draftRevision?: number }> {
  const enabled = await features.enabledFromLocals('manual-grading-drafts', ctx.locals);
  if (enabled !== Boolean(draft)) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The grading settings changed. Reload the grading page before saving.',
    });
  }
  if (!draft) return await saveFile();

  return await runInTransactionAsync(async () => {
    const { draftRevision } = await saveManualGradingDraft(ctx, { submissionId, draft }, true);
    return { ...(await saveFile()), draftRevision };
  });
}

const submissionProcedure = t.procedure
  .use(requireCourseInstancePermissionEdit)
  .use(async ({ ctx, next }) => {
    if (!(await features.enabledFromLocals('submission-file-annotations', ctx.locals))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'File annotation grading is not enabled.',
      });
    }
    return next({
      ctx: {
        scope: {
          userId: ctx.user.id,
          authnUserId: ctx.authn_user.id,
          assessmentQuestionId: ctx.assessment_question.id,
          assessmentId: ctx.assessment.id,
          courseInstanceId: ctx.course_instance.id,
        },
      },
    });
  })
  .input(z.object({ submissionId: IdSchema }));

const fileProcedure = submissionProcedure.input(
  z.object({ fileName: z.string().min(1).max(1024) }),
);

const rubricItemProcedure = submissionProcedure.input(z.object({ rubricItemId: IdSchema }));

export const submissionFileAnnotationsRouter = t.router({
  load: fileProcedure.query(({ input, ctx }) =>
    loadSubmissionFileAnnotations({ ...input, ...ctx.scope }).catch(annotationError),
  ),
  save: fileProcedure
    .input(
      z.object({
        sourceSha256: SourceSha256Schema,
        expectedRevision: z.number().int().nonnegative(),
        changes: AnnotationChangesSchema,
        draft: DraftChangeSchema.optional(),
      }),
    )
    .mutation(({ input: { draft, ...input }, ctx }) => {
      return saveWithGrade(ctx, input.submissionId, draft, () =>
        saveSubmissionFileAnnotations({
          selectedRubricItemIds: draft?.grade.selectedRubricItemIds,
          ...input,
          ...ctx.scope,
        }),
      ).catch(annotationError);
    }),
  previewRubricItemRemoval: rubricItemProcedure.query(({ input, ctx }) =>
    previewRubricItemRemoval({ ...input, ...ctx.scope }).catch(annotationError),
  ),
  removeRubricItem: rubricItemProcedure
    .input(
      z.object({
        versions: z.array(SubmissionFileAnnotationVersionSchema),
        draft: DraftChangeSchema.optional(),
      }),
    )
    .mutation(({ input: { draft, ...input }, ctx }) => {
      if (draft?.grade.selectedRubricItemIds.includes(input.rubricItemId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Uncheck the rubric item before removing its linked comments.',
        });
      }
      return saveWithGrade(ctx, input.submissionId, draft, () =>
        removeSubmissionFileAnnotationRubricItem({ ...input, ...ctx.scope }),
      ).catch(annotationError);
    }),
});
