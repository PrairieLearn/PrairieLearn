import { z } from 'zod';

import {
  CourseActionCatalogSchema,
  type CourseActionOutcome,
} from '@prairielearn/course-agent-types';

import type { CourseActionCatalogLoad, ToolReply } from '../sandbox/codex.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 60_000;
const CATALOG_TIMEOUT_MS = 5_000;

const UNAVAILABLE = 'Course actions are unavailable. Reload the PrairieLearn page.';

function isRedirect(response: Response) {
  return response.status >= 300 && response.status < 400;
}

/**
 * Fetches PrairieLearn's action catalog when starting a new thread so each action can be
 * registered as its own deferred dynamic tool. Distinguishes an absent route (`unavailable`, e.g.
 * older PrairieLearn) from a transient load failure (`failed`), so startup can fall back to the
 * on-demand legacy action tools instead of permanently dropping actions for the thread.
 */
export async function fetchCourseActionCatalog(
  context: PrairieLearnContext,
  {
    signal,
    onError,
  }: {
    signal?: AbortSignal;
    onError?: (error: unknown) => void;
  } = {},
): Promise<CourseActionCatalogLoad> {
  if (!context.courseId) return { status: 'unavailable' };
  const timeout = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(
      new URL(`/pl/course/${context.courseId}/course_agent/tools/actions`, context.plUrl),
      {
        headers: authHeaders(context),
        // A PrairieLearn without these routes sends the service to its login page.
        redirect: 'manual',
        signal: combinedSignal,
      },
    );
    if (isRedirect(response) || response.status === 404) return { status: 'unavailable' };
    if (!response.ok) {
      throw new Error(
        `PrairieLearn answered ${response.status} listing course actions: ${await errorMessage(response)}`,
      );
    }
    const { actions } = CourseActionCatalogSchema.parse(await response.json());
    return { status: 'loaded', actions };
  } catch (error) {
    if (!signal?.aborted) onError?.(error);
    return { status: 'failed' };
  }
}

/**
 * Serves legacy `list_course_actions` for threads started before per-action tools were registered
 * at thread start.
 */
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

/**
 * Runs an approved action through `POST /pl/course/:course_id/course_agent/tools/actions/:action`,
 * as the conversation's owner. PrairieLearn runs it in a transaction, so a 3xx/4xx refusal changed
 * nothing; any other answer, or none, leaves whether it ran unknown.
 */
export async function runCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
  onError?: (error: unknown) => void,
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
      const message = await errorMessage(response);
      return {
        status: 'failed',
        message: message || `PrairieLearn rejected the action (${response.status}).`,
      };
    }
    if (response.status !== 200) {
      throw new Error(`PrairieLearn answered ${response.status} running action ${action}`);
    }
    const { summary } = z.object({ summary: z.string() }).parse(await response.json());
    return { status: 'succeeded', summary };
  } catch (error) {
    onError?.(error);
    return { status: 'unknown' };
  }
}
