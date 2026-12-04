import { z } from 'zod';

import {
  type CourseActionCatalog,
  CourseActionCatalogSchema,
  type CourseActionResult,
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

/** Serves `list_course_actions` from `GET /pl/course/:course_id/course_agent/actions`. */
export async function listCourseActions(context: PrairieLearnContext): Promise<ToolReply> {
  if (!context.courseId) {
    return {
      success: false,
      text: 'Course actions are unavailable. Reload the PrairieLearn page.',
    };
  }
  const response = await fetch(
    new URL(`/pl/course/${context.courseId}/course_agent/actions`, context.plUrl),
    { headers: authHeaders(context), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
  );
  if (!response.ok) {
    return { success: false, text: `${response.status}: ${await errorMessage(response)}` };
  }
  return {
    success: true,
    text: describeCatalog(CourseActionCatalogSchema.parse(await response.json())),
  };
}

/**
 * Runs an approved action through `POST /pl/course/:course_id/course_agent/actions/:action`, as the
 * conversation's owner. PrairieLearn runs it in a transaction, so a refusal changed nothing, but a
 * lost or failed response leaves whether it ran unknown.
 */
export async function runCourseAction(
  context: PrairieLearnContext,
  action: string,
  input: Record<string, unknown>,
): Promise<NonNullable<CourseActionResult['outcome']>> {
  if (!context.courseId) {
    return {
      status: 'failed',
      message: 'Course actions are unavailable. Reload the PrairieLearn page.',
    };
  }
  let response: Response;
  try {
    response = await fetch(
      new URL(
        `/pl/course/${context.courseId}/course_agent/actions/${encodeURIComponent(action)}`,
        context.plUrl,
      ),
      {
        method: 'POST',
        headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
  } catch {
    return { status: 'unknown' };
  }
  if (response.status >= 400 && response.status < 500) {
    return { status: 'failed', message: await errorMessage(response) };
  }
  const ran = RunResponseSchema.safeParse(
    response.ok ? await response.json().catch(() => null) : null,
  );
  return ran.success ? { status: 'succeeded', summary: ran.data.summary } : { status: 'unknown' };
}

const RunResponseSchema = z.object({ summary: z.string() });
