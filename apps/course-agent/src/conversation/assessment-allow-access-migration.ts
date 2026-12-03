import { z } from 'zod';

import type { AllowAccessMigrationRequest, ToolReply } from '../sandbox/codex.js';
import type { CourseSandbox } from '../sandbox/sandbox.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const MigrationResponse = z.object({
  infoAssessment: z.string().nullable(),
  errors: z.array(z.string()),
  notes: z.array(z.string()),
});

const REQUEST_TIMEOUT_MS = 30_000;

function list(label: string, items: string[]) {
  return items.length > 0 ? [`${label}:`, ...items.map((item) => `- ${item}`)] : [];
}

/**
 * Serves `migrate_assessment_allow_access` from `POST /pl/course/:course_id/course_agent/data/assessment_allow_access_migration`:
 * PrairieLearn converts the assessment's legacy `allowAccess` rules, as its "Migrate to modern
 * format" button does, and the converted file replaces the one in the sandbox.
 */
export async function migrateAssessmentAllowAccess({
  sandbox,
  request,
  ...context
}: PrairieLearnContext & {
  sandbox: DurableObjectStub<CourseSandbox>;
  request: AllowAccessMigrationRequest;
}): Promise<ToolReply> {
  if (!context.courseId) {
    return { success: false, text: 'PrairieLearn is unavailable. Reload the PrairieLearn page.' };
  }
  const { path, fallback_release_date } = request;
  const infoAssessment = await sandbox.readCourseFile(path);
  const response = await fetch(
    new URL(
      `/pl/course/${context.courseId}/course_agent/data/assessment_allow_access_migration`,
      context.plUrl,
    ),
    {
      method: 'POST',
      headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
      body: JSON.stringify({ infoAssessment, fallbackReleaseDate: fallback_release_date }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    return { success: false, text: `${response.status}: ${await errorMessage(response)}` };
  }
  const result = MigrationResponse.parse(await response.json());
  if (result.infoAssessment === null) {
    return {
      success: false,
      text: [
        `${path} was not changed: PrairieLearn cannot convert its allowAccess rules automatically.`,
        ...list('Errors', result.errors),
        ...list('Notes', result.notes),
      ].join('\n'),
    };
  }
  await sandbox.writeCourseFile(path, result.infoAssessment);
  return {
    success: true,
    text: [
      `Replaced allowAccess with accessControl in ${path}.`,
      ...list('Notes', result.notes),
    ].join('\n'),
  };
}
