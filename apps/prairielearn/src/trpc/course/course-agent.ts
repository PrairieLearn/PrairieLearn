import { isDeepStrictEqual } from 'node:util';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
  CreateConversationInput,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@prairielearn/course-agent-types';
import { run } from '@prairielearn/run';
import { IdSchema } from '@prairielearn/zod';

import { courseAgentEnabled, scoutAccess } from '../../ee/lib/course-agent/access.js';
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

import { requireCoursePermissionPreviewOrCourseInstancePermissionView, t } from './init.js';

const requireCourseAgent = t.middleware(async (opts) => {
  if (!(await courseAgentEnabled(opts.ctx.locals))) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Scout is not available in this course.',
    });
  }
  const { locals, authz_data } = opts.ctx;
  const access = await scoutAccess(locals.course, authz_data);
  async function getConversation(id: string) {
    const conversation = await selectOptionalCourseAgentConversation({
      id,
      course_id: locals.course.id,
      user_id: locals.authn_user.id,
    });
    if (!conversation) throw new TRPCError({ code: 'NOT_FOUND' });
    if (!isDeepStrictEqual(conversation.access_scope, access.scope)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Your Scout permissions changed. Start a new chat.',
      });
    }
    return conversation;
  }
  return opts.next({ ctx: { access, getConversation } });
});

const courseAgentProcedure = t.procedure
  .use(requireCoursePermissionPreviewOrCourseInstancePermissionView)
  .use(requireCourseAgent);

export const courseAgentRouter = t.router({
  getReview: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema, reviewId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const conversation = await ctx.getConversation(input.conversationId);
      return getReview(ctx.course, conversation, input.reviewId);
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
      const conversation = await ctx.getConversation(input.conversationId);
      return postReviewDecision({ ...input, conversation });
    }),
  list: courseAgentProcedure.query(async ({ ctx }) => {
    const conversations = await selectCourseAgentConversationsForUser({
      course_id: ctx.course.id,
      user_id: ctx.locals.authn_user.id,
    });
    return {
      access: ctx.access,
      conversations: z
        .array(StaffCourseAgentConversationSchema)
        .parse(conversations.filter((c) => isDeepStrictEqual(c.access_scope, ctx.access.scope))),
    };
  }),

  usage: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema }))
    .output(CourseAgentConversationUsageSchema)
    .query(async ({ ctx, input }) => {
      const conversation = await ctx.getConversation(input.conversationId);
      return selectCourseAgentConversationUsage(conversation.id);
    }),

  limits: courseAgentProcedure
    .output(z.array(CourseAgentUsageLimitSchema))
    .query(async ({ ctx }) => selectCourseAgentUsageLimits(ctx.locals.authn_user.id)),

  resume: courseAgentProcedure
    .input(z.object({ conversationId: IdSchema }))
    .output(z.strictObject({ recovered: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const conversation = await ctx.getConversation(input.conversationId);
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
      const { workspace, scope } = ctx.access;
      const approvalMode = workspace.source === 'edit' ? input.approvalMode : 'approval_required';
      const pages = workspace.preview
        ? buildPageCatalog({ course: ctx.course, authz_data: ctx.authz_data })
        : [];
      const agentConversationId = await run(async () => {
        if (workspace.source !== 'edit' || (config.devMode && !config.fileEditorUseGit)) {
          return createLocalCourseAgentConversation(
            ctx.course.path,
            pages,
            approvalMode,
            workspace,
          );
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
          return createCourseAgentConversation({
            ...binding.data,
            pages,
            approvalMode,
            workspace,
          });
        }
      });
      const conversation = await insertCourseAgentConversation({
        course_id: ctx.course.id,
        user_id: ctx.locals.authn_user.id,
        agent_conversation_id: agentConversationId,
        access_scope: scope,
        title: formatCourseAgentConversationTitle(input.text || input.filenames.join(', ')),
      });
      return StaffCourseAgentConversationSchema.parse(conversation);
    }),

  /** The mode a new conversation starts in: the one the user last chose in this course. */
  defaultApprovalMode: courseAgentProcedure
    .output(EnumCourseAgentApprovalModeSchema)
    .query(async ({ ctx }) => {
      if (ctx.access.workspace.source !== 'edit') return 'approval_required' as const;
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
      if (ctx.access.workspace.source !== 'edit') throw new TRPCError({ code: 'FORBIDDEN' });
      if (input.conversationId) {
        const conversation = await ctx.getConversation(input.conversationId);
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
      const conversation = await ctx.getConversation(input.conversationId);
      const updated = await updateCourseAgentConversationTitle({
        conversation,
        title: input.title,
      });
      return StaffCourseAgentConversationSchema.parse(updated);
    }),
});

export interface CourseAgentError {
  Access: never;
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
