import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { features } from '../../lib/features/index.js';
import { promoteUnsavedSubmission } from '../../lib/unsaved-submissions.js';

import { requireCourseInstancePermissionEdit, t } from './init.js';

export interface UnsavedSubmissionsError {
  promote: never;
}

const promote = t.procedure
  .use(requireCourseInstancePermissionEdit)
  .input(z.object({ unsaved_submission_id: IdSchema, revision: z.string() }))
  .mutation(async ({ input, ctx }) => {
    if (
      !(await features.enabledFromLocals('unsaved-submissions-ui', ctx.locals)) ||
      !(await features.enabledFromLocals('unsaved-submissions-instructor-promotion', ctx.locals))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Unsaved submissions are not available' });
    }
    try {
      return await promoteUnsavedSubmission({
        ...input,
        assessment_id: ctx.assessment.id,
        course: ctx.course,
        authn_user_id: ctx.authn_user.id,
      });
    } catch (err) {
      if (err instanceof HttpStatusError) {
        if (err.status === 404) throw new TRPCError({ code: 'NOT_FOUND', message: err.message });
        if (err.status === 409) throw new TRPCError({ code: 'CONFLICT', message: err.message });
        if (err.status === 400) throw new TRPCError({ code: 'BAD_REQUEST', message: err.message });
      }
      throw err;
    }
  });

export const unsavedSubmissionsRouter = t.router({ promote });
