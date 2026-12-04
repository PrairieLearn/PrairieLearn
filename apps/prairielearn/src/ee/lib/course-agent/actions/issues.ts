import { z } from 'zod';

import { AugmentedError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { idsEqual } from '../../../../lib/id.js';
import { insertReportedIssue } from '../../../../lib/issues.js';
import { selectOptionalCourseInstanceById } from '../../../../models/course-instances.js';
import {
  closeIssues,
  selectIssuesByIdsInCourse,
  updateIssueOpen,
} from '../../../../models/issue.js';
import { selectQuestionById } from '../../../../models/question.js';
import { selectAndAuthzVariant, selectOptionalVariantById } from '../../../../models/variant.js';

import { type CourseActionContext, CourseActionError, action, count } from './action.js';

const IssuesInputSchema = z.strictObject({
  issue_ids: z
    .array(IdSchema)
    .min(1)
    .max(500)
    .describe('IDs of the issues, which are their numbers on the Issues page, such as 12 for #12.'),
});

/** The course's issues among `issueIds`; refused if one is not the course's. */
async function selectIssues(ctx: CourseActionContext, issueIds: string[]) {
  // The database returns IDs without leading zeros, so compare them that way.
  const ids = [...new Set(issueIds.map((id) => BigInt(id).toString()))];
  const issues = await selectIssuesByIdsInCourse({ course_id: ctx.course.id, issue_ids: ids });
  const found = new Set(issues.map((issue) => issue.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new CourseActionError(
      `This course has no issue with ID ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}. Check the issue numbers with the instructor.`,
    );
  }
  return issues;
}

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
    if (error instanceof AugmentedError && error.status === 403) {
      throw new CourseActionError(
        "The instructor needs Student Data Viewer access in this version's course instance to report an issue on it. Tell them, and do not retry.",
      );
    }
    throw error;
  }
  return variant;
}

export const issueActions = {
  issues_close: action({
    description:
      'Close open issues, as on the Issues page. Issues that are already closed are left as they are.',
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issues = await selectIssues(ctx, input.issue_ids);
      const closed = await closeIssues({
        issue_ids: issues.map((issue) => issue.id),
        course_id: ctx.course.id,
        authn_user_id: ctx.user.id,
      });
      const unchanged = issues.length - closed;
      return {
        summary: `Closed ${count(closed, 'issue')}${unchanged > 0 ? `, and left ${unchanged} already closed` : ''}.`,
      };
    },
  }),
  issues_reopen: action({
    description:
      'Reopen closed issues, as on the Issues page. Issues that are already open are left as they are.',
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issues = await selectIssues(ctx, input.issue_ids);
      const closed = issues.filter((issue) => !issue.open);
      // The Issues page reopens one issue at a time, so each is reopened and logged the same way.
      for (const issue of closed) {
        await updateIssueOpen({
          issue_id: issue.id,
          open: true,
          course_id: ctx.course.id,
          authn_user_id: ctx.user.id,
        });
      }
      const unchanged = issues.length - closed.length;
      return {
        summary: `Reopened ${count(closed.length, 'issue')}${unchanged > 0 ? `, and left ${unchanged} already open` : ''}.`,
      };
    },
  }),
  issues_report: action({
    description:
      'Report an issue on a question version, as the "Report an issue" button does. A version that belongs to a student needs Student Data Viewer access to its course instance.',
    courseRole: 'Previewer',
    input: ReportInputSchema,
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
