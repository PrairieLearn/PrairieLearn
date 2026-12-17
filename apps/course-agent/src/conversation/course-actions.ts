import { z } from 'zod';

import {
  type CourseActionCatalog,
  CourseActionCatalogSchema,
  type CourseActionOutcome,
} from '@prairielearn/course-agent-types';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 60_000;
const CATALOG_TIMEOUT_MS = 5_000;

const UNAVAILABLE = 'Course actions are unavailable. Reload the PrairieLearn page.';

function isRedirect(response: Response) {
  return response.status >= 300 && response.status < 400;
}

/**
 * Fetches PrairieLearn's action catalog when starting a new thread so each action can be
 * registered as its own deferred dynamic tool. Returns `null` when the route is absent (`3xx`/404)
 * or fails transiently (reporting unexpected errors to `onError`).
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
): Promise<CourseActionCatalog['actions'] | null> {
  if (!context.courseId) return null;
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
    if (isRedirect(response) || response.status === 404) return null;
    if (!response.ok) {
      throw new Error(
        `PrairieLearn answered ${response.status} listing course actions: ${await errorMessage(response)}`,
      );
    }
    const { actions } = CourseActionCatalogSchema.parse(await response.json());
    return actions;
  } catch (error) {
    if (!signal?.aborted) onError?.(error);
    return null;
  }
}

export async function checkCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
) {
  if (!context.courseId) return UNAVAILABLE;
  const response = await fetch(
    new URL(
      `/pl/course/${context.courseId}/course_agent/tools/actions/${encodeURIComponent(action)}/check`,
      context.plUrl,
    ),
    {
      method: 'POST',
      headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
      redirect: 'manual',
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    },
  );
  if (response.status === 204) return null;
  return response.status === 403 || response.status === 400 || response.status === 404
    ? (await errorMessage(response)) || UNAVAILABLE
    : UNAVAILABLE;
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
