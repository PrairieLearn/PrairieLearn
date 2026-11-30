import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { idsEqual } from '../../../../lib/id.js';
import { insertReportedIssue } from '../../../../lib/issues.js';
import { selectOptionalCourseInstanceById } from '../../../../models/course-instances.js';
import { selectQuestionById } from '../../../../models/question.js';
import { selectAndAuthzVariant, selectOptionalVariantById } from '../../../../models/variant.js';

import { type CourseActionContext, CourseActionError, action } from './action.js';

const ReportInputSchema = z.strictObject({
  variant_id: IdSchema.describe(
    'ID of the question version the issue is about, from the id column of the variants dataset.',
  ),
  description: z
    .string()
    .min(1)
    .max(1000)
    .describe('What is wrong, in the words the report will show.'),
});

/** The variant, if the instructor may see it as the question preview checks. */
async function selectReportableVariant(ctx: CourseActionContext, variantId: string) {
  const variant = await selectOptionalVariantById(variantId);
  if (!variant || !idsEqual(variant.course_id, ctx.course.id)) {
    throw new CourseActionError(
      `This course has no question version with ID ${variantId}. Find one in the variants dataset.`,
    );
  }
  try {
    // Without authz data, this checks the instructor's access to a student's version in its own
    // course instance, as the question preview does.
    await selectAndAuthzVariant({
      unsafe_variant_id: variant.id,
      variant_course: ctx.course,
      question_id: variant.question_id,
      authn_user: ctx.user,
      user: ctx.user,
      is_administrator: ctx.authz_data.is_administrator,
    });
  } catch (error) {
    if (error instanceof HttpStatusError && error.status === 403) {
      throw new CourseActionError(
        "The instructor needs Student Data Viewer access in this version's course instance to report an issue on it. Tell them, and do not retry.",
      );
    }
    throw error;
  }
  return variant;
}

export const issueActions = {
  issues_report: action({
    description:
      'Report an issue on a question version, as the "Report an issue" button does. A version that belongs to a student needs Student Data Viewer access to its course instance.',
    describe: (input) => `Report an issue on question version ${input.variant_id}`,
    requiredRole: ['Previewer'],
    input: ReportInputSchema,
    authorize: async ({ ctx, input }) => {
      await selectReportableVariant(ctx, input.variant_id);
    },
    run: async ({ ctx, input }) => {
      const variant = await selectReportableVariant(ctx, input.variant_id);
      const question = await selectQuestionById(variant.question_id);
      const issueId = await insertReportedIssue({
        variant,
        description: input.description,
        reportedBy: 'instructor',
        courseData: {
          question,
          course_instance: variant.course_instance_id
            ? await selectOptionalCourseInstanceById(variant.course_instance_id)
            : undefined,
          course: ctx.course,
        },
        userId: ctx.user.id,
        authnUserId: ctx.user.id,
      });
      return { summary: `Reported issue #${issueId} on ${question.qid}.` };
    },
  }),
};
