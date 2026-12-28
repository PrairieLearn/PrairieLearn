import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { AugmentedError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { applyReviewedRosterSync } from '../../ee/lib/lti13-roster-sync-apply.js';
import { RosterSyncReviewedChangeSchema } from '../../ee/lib/lti13-roster-sync-snapshot.js';
import {
  RosterSyncError,
  createManualRosterSync,
  selectLti13Links,
} from '../../ee/lib/lti13-roster-sync.js';
import { features } from '../../lib/features/index.js';

import { requireCourseInstancePermissionEdit, t } from './init.js';

export interface RosterSyncRouterError {
  Fetch: never;
  ApplyReview: never;
}

const rosterSyncProcedure = t.procedure
  .use(requireCourseInstancePermissionEdit)
  .use(async ({ ctx, next }) => {
    if (!(await features.enabledFromLocals('lti13-roster-sync', ctx.locals))) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied (feature not available)' });
    }
    if (!ctx.course_instance.modern_publishing) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Modern publishing is not enabled for this course instance.',
      });
    }
    return next();
  });

export const rosterSyncRouter = t.router({
  fetch: rosterSyncProcedure
    .input(z.object({ lti13CourseInstanceId: IdSchema }))
    .mutation(async ({ ctx, input }) => {
      const links = await selectLti13Links(ctx.course_instance.id);
      const instance = links.find(
        (link) => link.lti13_course_instance.id === input.lti13CourseInstanceId,
      );
      if (!instance) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'LMS course not found' });
      }

      try {
        const operation = await createManualRosterSync({
          instance,
          created_by: ctx.locals.authn_user.id,
        });
        return { operationId: operation.id };
      } catch (err) {
        if (err instanceof RosterSyncError) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: err.message, cause: err });
        }
        // The LMS's own status and message would look like they came from PrairieLearn.
        if (err instanceof AugmentedError) {
          throw new TRPCError({
            code: 'BAD_GATEWAY',
            message: `${instance.lti13_instance.name} didn't return this course's roster. Try again, and contact your administrator if this keeps happening.`,
            cause: err,
          });
        }
        throw err;
      }
    }),

  applyReview: rosterSyncProcedure
    .input(
      z.object({ operationId: IdSchema, reviewedChanges: RosterSyncReviewedChangeSchema.array() }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await applyReviewedRosterSync({
          operation_id: input.operationId,
          course_instance_id: ctx.course_instance.id,
          reviewedChanges: input.reviewedChanges,
          authzData: ctx.authz_data,
          requiredRole: ['Student Data Editor'],
        });
      } catch (err) {
        if (err instanceof RosterSyncError) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: err.message, cause: err });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message:
            'Something went wrong, so no changes were made. Fetch the roster again to retry.',
          cause: err,
        });
      }
    }),
});
