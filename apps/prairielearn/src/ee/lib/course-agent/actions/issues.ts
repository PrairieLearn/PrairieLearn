import { z } from 'zod';

import { AugmentedError, HttpStatusError } from '@prairielearn/error';
import { run } from '@prairielearn/run';
import { IdSchema } from '@prairielearn/zod';

import { insertReportedIssue } from '../../../../lib/issues.js';
import { selectOptionalCourseInstanceById } from '../../../../models/course-instances.js';
import { selectIssuesByIdsInCourse, updateIssuesOpen } from '../../../../models/issue.js';
import { selectOptionalQuestionById } from '../../../../models/question.js';
import { selectAndAuthzVariant } from '../../../../models/variant.js';

import { type CourseActionContext, action, canonicalIds, count, listSome } from './action.js';

const IssuesInputSchema = z.strictObject({
  issue_ids: z
    .array(IdSchema)
    .min(1)
    .max(500)
    .describe('IDs of the issues (their numbers on the Issues page, such as "12" for #12).'),
});

/** The issues as the card names them, such as `issues #12 and #15`, or `40 issues`. */
function describeIssues(issueIds: string[]) {
  const ids = canonicalIds(issueIds);
  if (ids.length > 5) return count(ids.length, 'issue');
  const numbers = ids.map((id) => `#${id}`);
  const last = numbers.pop();
  return `${ids.length === 1 ? 'issue' : 'issues'} ${numbers.length > 0 ? `${numbers.join(', ')} and ` : ''}${last}`;
}

/** The course's issue IDs among `issueIds`; refused if any is not the course's. */
async function selectIssueIds(ctx: CourseActionContext, issueIds: string[]) {
  const ids = canonicalIds(issueIds);
  const foundIds = await selectIssuesByIdsInCourse({ course_id: ctx.course.id, issue_ids: ids });
  const found = new Set(foundIds);
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new HttpStatusError(404, `This course has no issue with ID ${listSome(missing)}.`);
  }
  return foundIds;
}

const ReportInputSchema = z.strictObject({
  variant_id: IdSchema.describe('ID of the question variant the issue is about.'),
  description: z
    .string()
    .min(1)
    .max(1000)
    .describe('Description of what is wrong, shown in the reported issue.'),
});

/** The variant, question, and optional course instance if live and accessible to the user. */
async function selectReportableVariant(ctx: CourseActionContext, variantId: string) {
  const variant = await run(async () => {
    try {
      // Without authz data, this checks access to a student's variant in its course instance,
      // matching the question preview page.
      return await selectAndAuthzVariant({
        unsafe_variant_id: variantId,
        variant_course: ctx.course,
        authn_user: ctx.user,
        user: ctx.user,
        is_administrator: ctx.authz_data.is_administrator,
      });
    } catch (error) {
      if (error instanceof AugmentedError && error.status === 403) {
        if (error.message.includes('student data viewer')) {
          throw new HttpStatusError(
            403,
            "This action requires Student Data Viewer access in this variant's course instance.",
          );
        }
        throw new HttpStatusError(
          403,
          `This course has no accessible question variant with ID ${variantId}.`,
        );
      }
      throw error;
    }
  });
  const question = await selectOptionalQuestionById(variant.question_id);
  if (question?.deleted_at !== null) {
    throw new HttpStatusError(
      400,
      `Question variant ${variantId} belongs to a deleted question and cannot be reported on.`,
    );
  }
  const courseInstance = variant.course_instance_id
    ? await selectOptionalCourseInstanceById(variant.course_instance_id)
    : undefined;
  if (variant.course_instance_id && courseInstance?.deleted_at !== null) {
    throw new HttpStatusError(
      400,
      `Question variant ${variantId} belongs to a deleted course instance and cannot be reported on.`,
    );
  }
  return { variant, question, courseInstance: courseInstance ?? undefined };
}

export const issueActions = {
  issues_close: action({
    description:
      'Close open issues, as on the Issues page. Issues that are already closed are left unchanged.',
    describe: (input) => `Close ${describeIssues(input.issue_ids)}`,
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issue_ids = await selectIssueIds(ctx, input.issue_ids);
      const closed = await updateIssuesOpen({
        issue_ids,
        open: false,
        course_id: ctx.course.id,
        authn_user_id: ctx.user.id,
      });
      const unchanged = issue_ids.length - closed;
      return {
        summary: `Closed ${count(closed, 'issue')}${unchanged > 0 ? `, and left ${unchanged} already closed` : ''}.`,
      };
    },
  }),
  issues_reopen: action({
    description:
      'Reopen closed issues, as on the Issues page. Issues that are already open are left unchanged.',
    describe: (input) => `Reopen ${describeIssues(input.issue_ids)}`,
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issue_ids = await selectIssueIds(ctx, input.issue_ids);
      const reopened = await updateIssuesOpen({
        issue_ids,
        open: true,
        course_id: ctx.course.id,
        authn_user_id: ctx.user.id,
      });
      const unchanged = issue_ids.length - reopened;
      return {
        summary: `Reopened ${count(reopened, 'issue')}${unchanged > 0 ? `, and left ${unchanged} already open` : ''}.`,
      };
    },
  }),
  issues_report: action({
    description:
      'Report an issue on a question variant, as the "Report an issue" button does. A variant belonging to a student requires Student Data Viewer access to its course instance.',
    describe: (input) => `Report an issue on question variant ${input.variant_id}`,
    courseRole: 'Previewer',
    input: ReportInputSchema,
    run: async ({ ctx, input }) => {
      const { variant, question, courseInstance } = await selectReportableVariant(
        ctx,
        input.variant_id,
      );
      const issueId = await insertReportedIssue({
        variant,
        description: input.description,
        reportedBy: 'instructor',
        courseData: {
          question,
          course_instance: courseInstance,
          course: ctx.course,
        },
        userId: ctx.user.id,
        authnUserId: ctx.user.id,
      });
      return { summary: `Reported issue #${issueId} on ${question.qid}.` };
    },
  }),
};
