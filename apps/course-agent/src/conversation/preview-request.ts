import type { z } from 'zod';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 30_000;

/** Asks PrairieLearn which page to open for a preview tool's arguments. */
export async function requestPreview<T>(
  context: PrairieLearnContext,
  tool: 'preview_question' | 'preview_submission',
  body: unknown,
  schema: z.ZodType<T>,
  signal: AbortSignal,
): Promise<T> {
  if (!context.courseId) {
    throw new Error('Previews are unavailable. Reload the PrairieLearn page.');
  }
  const response = await fetch(
    new URL(`/pl/course/${context.courseId}/course_agent/tools/${tool}`, context.plUrl),
    {
      method: 'POST',
      headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    },
  );
  if (!response.ok) throw new Error((await errorMessage(response)) || `HTTP ${response.status}`);
  return schema.parse(await response.json());
}
