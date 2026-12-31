import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { generateSignedToken, getCheckedSignedTokenData } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { config } from '../../../lib/config.js';
import type { User } from '../../../lib/db-types.js';
import { selectUserById } from '../../../models/user.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';

function isServiceToken(authorization: string) {
  const supplied = Buffer.from(authorization);
  return (config.courseAgentServiceToken ?? []).some((token) => {
    const expected = Buffer.from(`Bearer ${token}`);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

async function selectOptionalConversation(conversationId: string | undefined) {
  const parsedId = z.uuid().safeParse(conversationId);
  return parsedId.success
    ? await selectOptionalCourseAgentConversationByAgentId(parsedId.data)
    : null;
}

async function selectConversationUser(userId: string) {
  // Administrator access never applies to the course agent, so it reads only what the user's own
  // course roles allow, the same as their pages without administrator access turned on.
  return { user: await selectUserById(userId), is_administrator: false };
}

/**
 * Authenticates an API request the course agent service makes for a conversation. The service
 * token proves the request comes from the service; the conversation identifies the user, whose
 * course roles then apply, without administrator access. The request may only reach its
 * conversation's course's navigation route, so a model in the sandbox cannot reach other courses
 * or other API routes.
 *
 * Returns null for a request that is not from the service.
 */
export async function authenticateCourseAgentRequest({
  authorization,
  conversationId,
  path,
}: {
  authorization: string | undefined;
  conversationId: string | undefined;
  path: string;
}): Promise<{ user: User; is_administrator: boolean } | { error: string } | null> {
  if (authorization === undefined || conversationId === undefined) return null;
  if (!isServiceToken(authorization)) return null;
  const conversation = await selectOptionalConversation(conversationId);
  if (!conversation) return { error: 'Invalid course agent conversation' };
  // Must match where api/v1/index.ts mounts the router the course agent calls.
  const allowed = `/course/${conversation.course_id}/agent_navigation`;
  if (path !== allowed && !path.startsWith(`${allowed}/`)) {
    return { error: "The course agent may only use its own course's navigation" };
  }
  return await selectConversationUser(conversation.user_id);
}

/**
 * Authenticates a request the course agent service makes to a tool route for a conversation, in
 * the same way as its API requests. The conversation must belong to the requested course, so a
 * model in the sandbox cannot reach other courses' data.
 */
export async function authenticateCourseAgentToolRequest({
  authorization,
  conversationId,
  courseId,
}: {
  authorization: string | undefined;
  conversationId: string | undefined;
  courseId: string;
}): Promise<{ user: User; is_administrator: boolean } | { status: number; error: string }> {
  if (authorization === undefined || !isServiceToken(authorization)) {
    return { status: 401, error: 'A course agent service token must be provided' };
  }
  return await authenticateConversation(conversationId, courseId);
}

export const PREVIEW_COOKIE = 'pl_course_agent_preview';
const PREVIEW_COOKIE_MAX_AGE_MS = 15 * 60 * 1000;
const PreviewCookieSchema = z.object({ course_agent_preview: z.uuid(), question_id: IdSchema });

/** Lets the agent's browser open one question's preview for a conversation, and nothing else. */
export function generatePreviewCookie(conversationId: string, questionId: string) {
  return generateSignedToken(
    { course_agent_preview: conversationId, question_id: questionId },
    config.secretKey,
  );
}

export async function authenticateCourseAgentPreviewRequest(
  cookie: string | undefined,
  courseId: string,
) {
  const data = PreviewCookieSchema.safeParse(
    getCheckedSignedTokenData(cookie ?? '', config.secretKey, {
      maxAge: PREVIEW_COOKIE_MAX_AGE_MS,
    }),
  );
  if (!data.success) {
    return { status: 401, error: 'This question preview has expired. Open the question again.' };
  }
  const agent = await authenticateConversation(data.data.course_agent_preview, courseId);
  return { ...agent, preview_question_id: data.data.question_id };
}

async function authenticateConversation(conversationId: string | undefined, courseId: string) {
  const conversation = await selectOptionalConversation(conversationId);
  if (!conversation) return { status: 403, error: 'Invalid course agent conversation' };
  if (conversation.course_id !== courseId) {
    return { status: 403, error: 'The course agent may only use its own course' };
  }
  return await selectConversationUser(conversation.user_id);
}
