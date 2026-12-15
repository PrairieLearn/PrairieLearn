import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { IdSchema } from '@prairielearn/zod';

import { selectIssuesByIdsInCourse, updateIssuesOpen } from '../../../../models/issue.js';

import { type CourseActionContext, count, courseAction, listSome } from './action.js';

const IssuesInputSchema = z.strictObject({
  issue_ids: z
    .array(IdSchema)
    .min(1)
    .max(500)
    .describe('IDs of the issues (their numbers on the Issues page, such as "12" for #12).'),
});

/** The issues as the card names them, such as `issues #12 and #15`, or `40 issues`. */
function describeIssues(issueIds: string[]) {
  const ids = [...new Set(issueIds)];
  if (ids.length > 5) return count(ids.length, 'issue');
  const numbers = ids.map((id) => `#${id}`);
  const last = numbers.pop();
  return `${ids.length === 1 ? 'issue' : 'issues'} ${numbers.length > 0 ? `${numbers.join(', ')}${numbers.length > 1 ? ',' : ''} and ` : ''}${last}`;
}

/** The course's issue IDs among `issueIds`; refused if any is not the course's. */
async function selectIssueIds(ctx: CourseActionContext, issueIds: string[]) {
  const ids = [...new Set(issueIds)];
  const foundIds = await selectIssuesByIdsInCourse({ course_id: ctx.course.id, issue_ids: ids });
  const found = new Set(foundIds);
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new HttpStatusError(404, `This course has no issue with ID ${listSome(missing)}.`);
  }
  return foundIds;
}

export const issueActions = {
  close_issues: courseAction({
    title: 'Close issues',
    description: 'Close open issues. Issues that are already closed are left unchanged.',
    annotations: { destructiveHint: false, idempotentHint: true },
    describe: (input) => `Close ${describeIssues(input.issue_ids)}`,
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issue_ids = await selectIssueIds(ctx, input.issue_ids);
      const { updatedCount: closed } = await updateIssuesOpen({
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
  reopen_issues: courseAction({
    title: 'Reopen issues',
    description: 'Reopen closed issues. Issues that are already open are left unchanged.',
    annotations: { destructiveHint: false, idempotentHint: true },
    describe: (input) => `Reopen ${describeIssues(input.issue_ids)}`,
    courseRole: 'Editor',
    input: IssuesInputSchema,
    run: async ({ ctx, input }) => {
      const issue_ids = await selectIssueIds(ctx, input.issue_ids);
      const { updatedCount: reopened } = await updateIssuesOpen({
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
};
