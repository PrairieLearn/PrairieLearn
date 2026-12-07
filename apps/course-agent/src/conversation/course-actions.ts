import { z } from 'zod';

import {
  CourseActionCatalogSchema,
  type CourseActionOutcome,
} from '@prairielearn/course-agent-types';

import type { ToolReply } from '../sandbox/codex.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 60_000;

const UNAVAILABLE = 'Course actions are unavailable. Reload the PrairieLearn page.';

function isRedirect(response: Response) {
  return response.status >= 300 && response.status < 400;
}

/** Serves `list_course_actions` from `GET /pl/course/:course_id/course_agent/tools/actions`. */
export async function listCourseActions(context: PrairieLearnContext): Promise<ToolReply> {
  if (!context.courseId) return { success: false, text: UNAVAILABLE };
  const response = await fetch(
    new URL(`/pl/course/${context.courseId}/course_agent/tools/actions`, context.plUrl),
    {
      headers: authHeaders(context),
      // A PrairieLearn without these routes sends the service to its login page.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (isRedirect(response)) return { success: false, text: UNAVAILABLE };
  if (!response.ok) {
    return { success: false, text: `${response.status}: ${await errorMessage(response)}` };
  }
  const { actions } = CourseActionCatalogSchema.parse(await response.json());
  return {
    success: true,
    text: `Course actions change state in PrairieLearn outside course files. Ask for one with request_course_action; it runs as the instructor once approved. IDs are strings and come from course data (get_course_data).\n\n${JSON.stringify(actions)}`,
  };
}

/** PrairieLearn's reason for refusing a request, from a `4xx { message }` answer, or null. */
async function refusal(response: Response) {
  const body = await response.json().catch(() => null);
  return z.object({ message: z.string().min(1) }).safeParse(body).data?.message ?? null;
}

/**
 * Runs an approved action through `POST /pl/course/:course_id/course_agent/tools/actions/:action`,
 * as the conversation's owner. PrairieLearn runs it in a transaction, so a 3xx/4xx refusal changed
 * nothing; any other answer, or none, leaves whether it ran unknown.
 */
export async function runCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
): Promise<CourseActionOutcome> {
  if (!context.courseId) return { status: 'failed', message: UNAVAILABLE };
  try {
    const response = await fetch(
      new URL(
        `/pl/course/${context.courseId}/course_agent/tools/actions/${encodeURIComponent(action)}`,
        context.plUrl,
      ),
      {
        method: 'POST',
        headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
        // A PrairieLearn without these routes sends the service to its login page.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (isRedirect(response)) return { status: 'failed', message: UNAVAILABLE };
    if (response.status >= 400 && response.status < 500) {
      return {
        status: 'failed',
        message:
          (await refusal(response)) ?? `PrairieLearn rejected the action (${response.status}).`,
      };
    }
    const ran = z
      .object({ summary: z.string() })
      .safeParse(response.status === 200 ? await response.json().catch(() => null) : null);
    return ran.success ? { status: 'succeeded', summary: ran.data.summary } : { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}
