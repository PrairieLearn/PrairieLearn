import { AllowAccessMigrationResultSchema } from '@prairielearn/course-agent-types';

import type { AllowAccessMigrationRequest, ToolReply } from '../sandbox/codex.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 30_000;

function list(label: string, items: string[]) {
  return items.length > 0 ? [`${label}:`, ...items.map((item) => `- ${item}`)] : [];
}

/**
 * Serves `migrate_assessment_allow_access` from `POST /pl/course/:course_id/course_agent/data/assessment_allow_access_migration`:
 * PrairieLearn converts the legacy `allowAccess` rules, as its "Migrate to modern format" button
 * does, and the model puts the result in the file.
 */
export async function migrateAssessmentAllowAccess({
  request,
  ...context
}: PrairieLearnContext & { request: AllowAccessMigrationRequest }): Promise<ToolReply> {
  if (!context.courseId) {
    return { success: false, text: 'PrairieLearn is unavailable. Reload the PrairieLearn page.' };
  }
  const response = await fetch(
    new URL(
      `/pl/course/${context.courseId}/course_agent/data/assessment_allow_access_migration`,
      context.plUrl,
    ),
    {
      method: 'POST',
      headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    return { success: false, text: `${response.status}: ${await errorMessage(response)}` };
  }
  const result = AllowAccessMigrationResultSchema.parse(await response.json());
  if (result.accessControl === null) {
    return {
      success: false,
      text: [
        'PrairieLearn cannot convert these allowAccess rules automatically.',
        ...list('Errors', result.errors),
        ...list('Notes', result.notes),
      ].join('\n'),
    };
  }
  return {
    success: true,
    text: [
      'Replace allowAccess in infoAssessment.json with this accessControl:',
      JSON.stringify(result.accessControl, null, 2),
      ...list('Notes', result.notes),
    ].join('\n'),
  };
}
