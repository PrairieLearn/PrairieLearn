import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import {
  selectEnrollmentsByIdsInCourseInstance,
  setEnrollmentsGuest,
} from '../../models/enrollment.js';
import { MAX_GUEST_ENROLLMENTS } from '../../pages/instructorStudents/instructorStudents.shared.js';

import { requireCourseInstancePermissionEdit, t } from './init.js';

export interface EnrollmentsError {
  SetGuest: never;
}

const setGuest = t.procedure
  .use(requireCourseInstancePermissionEdit)
  .input(
    z.object({
      enrollmentIds: z.array(IdSchema).min(1).max(MAX_GUEST_ENROLLMENTS),
      isGuest: z.boolean(),
    }),
  )
  .output(z.object({ changed: z.number(), unchanged: z.number(), notFound: z.number() }))
  .mutation(async ({ ctx, input }) => {
    if (!ctx.course_instance.modern_publishing) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Modern publishing is not enabled for this course instance.',
      });
    }

    const enrollmentIds = [...new Set(input.enrollmentIds)];
    const enrollments = await selectEnrollmentsByIdsInCourseInstance({
      ids: enrollmentIds,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Editor'],
      authzData: ctx.authz_data,
    });
    const changedEnrollments = await setEnrollmentsGuest({
      enrollments,
      isGuest: input.isGuest,
      courseInstance: ctx.course_instance,
      requiredRole: ['Student Data Editor'],
      authzData: ctx.authz_data,
    });

    return {
      changed: changedEnrollments.length,
      unchanged: enrollments.length - changedEnrollments.length,
      notFound: enrollmentIds.length - enrollments.length,
    };
  });

export const enrollmentsRouter = t.router({ setGuest });
