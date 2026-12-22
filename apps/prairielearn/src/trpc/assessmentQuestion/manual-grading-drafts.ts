import { TRPCError } from '@trpc/server';
import { isEqual } from 'es-toolkit';
import { z } from 'zod';

import { runInTransactionAsync } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { features } from '../../lib/features/index.js';
import {
  type DraftChange,
  DraftChangeSchema,
  GradingVersionSchema,
} from '../../lib/manual-grading-draft.js';
import {
  ManualGradingConflict,
  discardManualGradingDraft,
  lockManualGradingDraft,
  writeManualGradingDraft,
} from '../../models/manual-grading-draft.js';
import { selectCompleteRubric } from '../../models/rubrics.js';

import { type createContext, requireCourseInstancePermissionEdit, t } from './init.js';

export interface ManualGradingDraftsError {
  Save: never;
  Discard: never;
}

function draftError(error: unknown): never {
  if (error instanceof ManualGradingConflict) {
    throw new TRPCError({ code: 'CONFLICT', message: error.message });
  }
  throw error;
}

/** The caller holds this transaction open until any accompanying file changes are saved. */
export async function saveManualGradingDraft(
  ctx: ReturnType<typeof createContext>,
  { submissionId, draft }: { submissionId: string; draft: DraftChange },
  includesFileChanges = false,
) {
  const assessmentQuestionId = ctx.assessment_question.id;
  const state = await lockManualGradingDraft({ submissionId, assessmentQuestionId }, draft).catch(
    draftError,
  );
  if (state.stale && !draft.review) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The grade or rubric changed. Review the draft before saving.',
    });
  }

  // Pen strokes and feedback edits can reuse the last validated rubric selection.
  const ids = draft.grade.selectedRubricItemIds;
  if (ids.length && (state.stale || !isEqual(ids, state.grade?.selectedRubricItemIds))) {
    if (new Set(ids).size !== ids.length) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'A rubric item was selected twice.' });
    }
    const { rubric, rubric_items } = await selectCompleteRubric(assessmentQuestionId);
    const active = new Set(rubric_items.map((item) => item.id));
    if (!rubric || rubric.deleted_at || ids.some((id) => !active.has(id))) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A selected rubric item is no longer available. Reload to review the rubric.',
      });
    }
  }

  const draftRevision = await writeManualGradingDraft({
    submissionId,
    userId: ctx.user.id,
    baseVersion: state.baseVersion,
    grade: draft.grade,
    includesFileChanges: includesFileChanges || state.includesFileChanges,
  });
  return { draftRevision };
}

const draftProcedure = t.procedure
  .use(requireCourseInstancePermissionEdit)
  .use(async ({ ctx, next }) => {
    if (!(await features.enabledFromLocals('manual-grading-drafts', ctx.locals))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Manual grading drafts are not enabled.',
      });
    }
    return next();
  })
  .input(z.object({ submissionId: IdSchema }));

export const manualGradingDraftsRouter = t.router({
  save: draftProcedure
    .input(z.object({ draft: DraftChangeSchema }))
    .mutation(({ input, ctx }) => runInTransactionAsync(() => saveManualGradingDraft(ctx, input))),
  discard: draftProcedure
    .input(z.object({ expected: GradingVersionSchema }))
    .mutation(async ({ input, ctx }) =>
      discardManualGradingDraft({
        canAnnotate: await features.enabledFromLocals('submission-file-annotations', ctx.locals),
        submissionId: input.submissionId,
        expected: input.expected,
        assessmentQuestionId: ctx.assessment_question.id,
        userId: ctx.user.id,
        authnUserId: ctx.authn_user.id,
      }).catch(draftError),
    ),
});
