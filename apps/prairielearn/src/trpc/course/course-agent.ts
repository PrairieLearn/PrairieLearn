import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  CreateConversationInput,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@prairielearn/course-agent-types';
import { run } from '@prairielearn/run';
import { IdSchema } from '@prairielearn/zod';

import {
  INSUFFICIENT_COURSE_ROLE_MESSAGE,
  courseRepositoryChanged,
  getCourseAgentPermissions,
} from '../../ee/lib/course-agent/access.js';
import { getReview, postReviewDecision } from '../../ee/lib/course-agent/apply-changes.js';
import {
  createCourseAgentConversation,
  createLocalCourseAgentConversation,
  resumeCourseAgentConversation,
  setCourseAgentApprovalMode,
} from '../../ee/lib/course-agent/client.js';
import { buildPageCatalog } from '../../ee/lib/course-agent/pages.js';
import { formatCourseAgentConversationTitle } from '../../ee/lib/course-agent/title.js';
import {
  CourseAgentUsageLimitSchema,
  selectCourseAgentUsageLimits,
} from '../../ee/lib/course-agent/usage.js';
import {
  insertCourseAgentConversation,
  selectCourseAgentConversationsForUser,
  selectOptionalCourseAgentConversation,
  updateCourseAgentConversationTitle,
} from '../../ee/models/course-agent-conversation.js';
import {
  CourseAgentConversationUsageSchema,
  selectCourseAgentConversationUsage,
} from '../../ee/models/course-agent-usage-report.js';
import {
  selectCourseAgentUserSettings,
  updateCourseAgentUserDefaultApprovalMode,
} from '../../ee/models/course-agent-user-settings.js';
import { StaffCourseAgentConversationSchema } from '../../lib/client/safe-db-types.js';
import { config } from '../../lib/config.js';
import { EnumCourseAgentApprovalModeSchema } from '../../lib/db-types.js';
import { parseGithubRepository } from '../../lib/github-utils.js';

import { t } from './init.js';

// Checks the signed-in user's own role, even while they view the course as another user or role.
const requireCoursePermissionView = t.middleware(async (opts) => {
  const scoutPermissions = await getCourseAgentPermissions(opts.ctx.locals);
  if (!scoutPermissions) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Scout is not available in this course.',
    });
  }
  if (!scoutPermissions.has_course_permission_view) {
    throw new TRPCError({ code: 'FORBIDDEN', message: INSUFFICIENT_COURSE_ROLE_MESSAGE });
  }
  return opts.next({ ctx: { scoutPermissions } });
});

const courseAgentProcedure = t.procedure.use(requireCoursePermissionView);

export const courseAgentRouter = t.router({
  getReview: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema, reviewId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      return {
        ...(await getReview(ctx.course, conversation, input.reviewId)),
        canEdit: ctx.scoutPermissions.has_course_permission_edit,
      };
    }),
  postReviewDecision: courseAgentProcedure
    .input(
      z.discriminatedUnion('decision', [
        z.object({
          conversationId: IdSchema,
          reviewId: z.uuid(),
          decision: z.literal('approved'),
        }),
        z.object({
          conversationId: IdSchema,
          reviewId: z.uuid(),
          decision: z.literal('denied'),
          viaMessage: z.boolean().optional(),
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      return postReviewDecision({ ...input, conversation });
    }),
  list: courseAgentProcedure.query(async ({ ctx }) => {
    const conversations = await selectCourseAgentConversationsForUser({
      course_id: ctx.course.id,
      user_id: ctx.locals.authn_user.id,
    });
    return z.array(StaffCourseAgentConversationSchema).parse(conversations);
  }),

  /** Whether the course's repository or branch changed, so the conversation can't continue. */
  repositoryChanged: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema }))
    .output(z.boolean())
    .query(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      return courseRepositoryChanged(ctx.course, conversation);
    }),

  usage: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema }))
    .output(CourseAgentConversationUsageSchema)
    .query(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      return selectCourseAgentConversationUsage(conversation.id);
    }),

  limits: courseAgentProcedure
    .output(z.array(CourseAgentUsageLimitSchema))
    .query(async ({ ctx }) => selectCourseAgentUsageLimits(ctx.locals.authn_user.id)),

  resume: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema }))
    .output(z.strictObject({ recovered: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      return resumeCourseAgentConversation(conversation.agent_conversation_id);
    }),

  // Record only conversations whose Cloudflare startup succeeded.
  // The browser sends the mode it shows, so the new conversation starts in that mode.
  create: courseAgentProcedure
    .input(
      z
        .object({
          text: z.string().trim().max(20_000),
          /** Names a conversation whose first message is only files. */
          filenames: z
            .array(z.string().trim().min(1).max(255))
            .max(MAX_ATTACHMENTS_PER_MESSAGE)
            .default([]),
          approvalMode: EnumCourseAgentApprovalModeSchema,
        })
        .refine(({ text, filenames }) => text.length > 0 || filenames.length > 0, {
          message: 'A message needs text or an attachment.',
        }),
    )
    .mutation(async ({ ctx, input }) => {
      const { agentConversationId, source } = await run(async () => {
        if (config.devMode && !config.fileEditorUseGit) {
          const agentConversationId = await createLocalCourseAgentConversation(
            ctx.course.path,
            buildPageCatalog({ course: ctx.course, authz_data: ctx.scoutPermissions }),
            input.approvalMode,
          );
          return { agentConversationId, source: null };
        } else {
          const repository = parseGithubRepository(ctx.course.repository ?? '');
          if (!repository || !ctx.course.branch) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Configure a GitHub repository and branch before starting a conversation.',
            });
          }
          const binding = CreateConversationInput.safeParse({
            repository: `${repository.owner}/${repository.repo}`,
            branch: ctx.course.branch,
          });
          if (!binding.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'The course repository or branch is invalid.',
            });
          }
          const agentConversationId = await createCourseAgentConversation({
            ...binding.data,
            pages: buildPageCatalog({ course: ctx.course, authz_data: ctx.scoutPermissions }),
            approvalMode: input.approvalMode,
          });
          return { agentConversationId, source: binding.data };
        }
      });
      const conversation = await insertCourseAgentConversation({
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
        agent_conversation_id: agentConversationId,
        title: formatCourseAgentConversationTitle(input.text || input.filenames.join(', ')),
        source,
      });
      return StaffCourseAgentConversationSchema.parse(conversation);
    }),

  /** The mode a new conversation starts in: the one the user last chose in this course. */
  defaultApprovalMode: courseAgentProcedure
    .output(EnumCourseAgentApprovalModeSchema)
    .query(async ({ ctx }) => {
      const settings = await selectCourseAgentUserSettings({
        user_id: ctx.locals.authn_user.id,
        course_id: ctx.course.id,
      });
      return settings.default_approval_mode;
    }),

  // Sets the conversation's mode, if one is given, and remembers the choice for new conversations.
  // The conversation's agent service object holds its mode.
  setApprovalMode: courseAgentProcedure
    .input(
      z.object({
        conversationId: IdSchema.optional(),
        approvalMode: EnumCourseAgentApprovalModeSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.conversationId) {
        const conversation = await selectOptionalCourseAgentConversation({
          id: input.conversationId,
          course_id: ctx.course.id,
          user_id: ctx.locals.authn_user.id,
        });
        if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
        await setCourseAgentApprovalMode(conversation.agent_conversation_id, input.approvalMode);
      }
      await updateCourseAgentUserDefaultApprovalMode({
        user_id: ctx.locals.authn_user.id,
        course_id: ctx.course.id,
        default_approval_mode: input.approvalMode,
      });
    }),

  // The agent service generates a title from the first message and publishes it to the
  // conversation's owner, whose browser saves it here.
  setTitle: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema, title: z.string().trim().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const conversation = await selectOptionalCourseAgentConversation({
        id: input.conversationId,
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
      });
      if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
      const updated = await updateCourseAgentConversationTitle({
        conversation,
        title: input.title,
      });
      return StaffCourseAgentConversationSchema.parse(updated);
    }),
});

export interface CourseAgentError {
  List: never;
  Usage: never;
  Limits: never;
  Create: never;
  Resume: never;
  GetReview: never;
  PostReviewDecision: never;
  SetTitle: never;
  SetApprovalMode: never;
  DefaultApprovalMode: never;
}
