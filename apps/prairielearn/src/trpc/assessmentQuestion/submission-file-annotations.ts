import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { features } from '../../lib/features/index.js';
import { SubmissionFileAnnotationError } from '../../lib/submission-file-annotations/error.js';
import { loadSubmissionFileAnnotations } from '../../models/submission-file-annotation.js';

import { requireCourseInstancePermissionEdit, t } from './init.js';

function annotationError(error: unknown): never {
  if (error instanceof SubmissionFileAnnotationError) {
    throw new TRPCError({ code: error.code, message: error.message });
  }
  throw error;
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

export const submissionFileAnnotationsRouter = t.router({
  load: fileProcedure.query(({ input, ctx }) =>
    loadSubmissionFileAnnotations({ ...input, ...ctx.scope }).catch(annotationError),
  ),
});
