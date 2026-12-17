import { timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { config } from '../../../lib/config.js';
import type { User } from '../../../lib/db-types.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';

import { currentScoutAccess } from './access.js';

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

/**
 * Authenticates an API request the course agent service makes for a conversation. The service
 * token proves the request comes from the service; the conversation identifies the user, whose
 * current course permissions then apply. The request may only reach its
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
  const access = await currentScoutAccess(conversation);
  if (!access?.authz_data.has_course_permission_preview) {
    return { error: 'Scout permissions changed' };
  }
  // The token is bound to this single navigation route. Only course pages may be resolved.
  return { user: access.user, is_administrator: access.administrator };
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
}): Promise<
  | {
      user: User;
      is_administrator: boolean;
      access: NonNullable<Awaited<ReturnType<typeof currentScoutAccess>>>;
    }
  | { status: number; error: string }
> {
  if (authorization === undefined || !isServiceToken(authorization)) {
    return { status: 401, error: 'A course agent service token must be provided' };
  }
  const conversation = await selectOptionalConversation(conversationId);
  if (!conversation) return { status: 403, error: 'Invalid course agent conversation' };
  if (conversation.course_id !== courseId) {
    return { status: 403, error: 'The course agent may only use its own course' };
  }
  const access = await currentScoutAccess(conversation);
  if (!access) {
    return { status: 403, error: 'The course agent is no longer available for this conversation.' };
  }
  return { user: access.user, is_administrator: false, access };
}
