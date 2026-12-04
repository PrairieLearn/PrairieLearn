import { z } from 'zod';

import {
  type CourseActionCatalog,
  CourseActionCatalogSchema,
  type CourseActionOutcome,
} from '@prairielearn/course-agent-types';

import type { ToolReply } from '../sandbox/codex.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 60_000;

const JsonSchemaProperty = z.looseObject({
  type: z.union([z.string(), z.array(z.string())]).optional(),
  enum: z.array(z.unknown()).optional(),
  description: z.string().optional(),
  items: z.looseObject({ type: z.string().optional() }).optional(),
  minItems: z.number().optional(),
  maxItems: z.number().optional(),
});
const InputSchema = z.looseObject({
  properties: z.record(z.string(), JsonSchemaProperty).default({}),
  required: z.array(z.string()).default([]),
});

/** One line per input, such as `description (string, required): What is wrong.` */
function describeInput(
  name: string,
  property: z.infer<typeof JsonSchemaProperty>,
  required: boolean,
) {
  const types = Array.isArray(property.type) ? property.type : property.type ? [property.type] : [];
  const base = types.filter((type) => type !== 'null').join(' or ');
  const size =
    property.minItems !== undefined && property.maxItems !== undefined
      ? ` of ${property.minItems} to ${property.maxItems}`
      : '';
  const type = property.enum
    ? `one of ${property.enum.join(', ')}`
    : base === 'array'
      ? `list${size} ${property.items?.type ?? 'value'}`
      : base;
  const details = [type, required ? 'required' : 'optional'].filter(Boolean).join(', ');
  return `    ${name} (${details})${property.description ? `: ${property.description}` : ''}`;
}

function describeCatalog(catalog: CourseActionCatalog) {
  return [
    `Course actions (API version ${catalog.version}). Each changes something in PrairieLearn that course files do not hold. Ask for one with request_course_action; it runs, as the instructor, only once it is approved. IDs are strings and come from course data (get_course_data).`,
    ...Object.entries(catalog.actions).flatMap(([name, action]) => {
      const input = InputSchema.parse(action.input);
      return [
        '',
        `${name}: ${action.description}`,
        '  Input:',
        ...Object.entries(input.properties).map(([key, property]) =>
          describeInput(key, property, input.required.includes(key)),
        ),
      ];
    }),
  ].join('\n');
}

const UNAVAILABLE = 'Course actions are unavailable. Reload the PrairieLearn page.';

/** Serves `list_course_actions` from `GET /pl/course/:course_id/course_agent/actions`. */
export async function listCourseActions(context: PrairieLearnContext): Promise<ToolReply> {
  if (!context.courseId) return { success: false, text: UNAVAILABLE };
  const response = await fetch(
    new URL(`/pl/course/${context.courseId}/course_agent/actions`, context.plUrl),
    {
      headers: authHeaders(context),
      // A PrairieLearn without these routes sends the service to its login page.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    return { success: false, text: `${response.status}: ${await errorMessage(response)}` };
  }
  return {
    success: true,
    text: describeCatalog(CourseActionCatalogSchema.parse(await response.json())),
  };
}

function actionUrl(context: PrairieLearnContext, action: string, suffix = '') {
  return new URL(
    `/pl/course/${context.courseId}/course_agent/actions/${encodeURIComponent(action)}${suffix}`,
    context.plUrl,
  );
}

function postAction(context: PrairieLearnContext, url: URL, input: Record<string, unknown>) {
  return fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
    // A PrairieLearn without these routes sends the service to its login page.
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

/** PrairieLearn's reason for refusing a request, from a `4xx { message }` answer, or null. */
async function refusal(response: Response) {
  if (response.status < 400 || response.status >= 500) return null;
  const body = await response.json().catch(() => null);
  return z.object({ message: z.string().min(1) }).safeParse(body).data?.message ?? null;
}

/**
 * Asks PrairieLearn whether the conversation's owner could run this action as asked, before the
 * instructor is asked to approve it. Returns the reason for the agent if not.
 */
export async function checkCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
): Promise<string | null> {
  if (!context.courseId) return UNAVAILABLE;
  try {
    const response = await postAction(context, actionUrl(context, action, '/check'), input);
    if (response.status === 200) return null;
    return (
      (await refusal(response)) ??
      `PrairieLearn could not check the action (${response.status}). Try again later.`
    );
  } catch {
    return 'PrairieLearn could not check the action. Try again later.';
  }
}

/**
 * Runs an approved action through `POST /pl/course/:course_id/course_agent/actions/:action`, as the
 * conversation's owner. PrairieLearn runs it in a transaction, so its refusal changed nothing; any
 * other answer, or none, leaves whether it ran unknown.
 */
export async function runCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
): Promise<CourseActionOutcome> {
  if (!context.courseId) return { status: 'failed', message: UNAVAILABLE };
  try {
    const response = await postAction(context, actionUrl(context, action), input);
    const message = await refusal(response);
    if (message !== null) return { status: 'failed', message };
    const ran = z
      .object({ summary: z.string() })
      .safeParse(response.status === 200 ? await response.json() : null);
    return ran.success ? { status: 'succeeded', summary: ran.data.summary } : { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}
