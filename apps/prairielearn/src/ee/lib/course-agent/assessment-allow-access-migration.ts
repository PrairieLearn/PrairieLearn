import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { DatetimeLocalStringSchema } from '@prairielearn/zod';

import {
  migrateAllowAccess,
  migrateAssessmentJson,
} from '../../../lib/assessment-access-control/migration.js';
import { formatJsonWithPrettier } from '../../../lib/prettier.js';
import type { AssessmentAccessRuleJson } from '../../../schemas/infoAssessment.js';

const RequestSchema = z.strictObject({
  infoAssessment: z.string(),
  fallbackReleaseDate: DatetimeLocalStringSchema,
});

const AssessmentSchema = z.looseObject({ allowAccess: z.array(z.unknown()) });

/**
 * Converts an assessment's legacy `allowAccess` rules to `accessControl` with the converter the
 * assessment access page and course instance copies use. Errors in the result mean the rules
 * can't be converted automatically, and `infoAssessment` is null. Problems with the request are
 * an `HttpStatusError` whose message is written for the agent.
 */
export async function migrateAssessmentAllowAccess(request: unknown) {
  const parsed = RequestSchema.safeParse(request);
  if (!parsed.success) throw new HttpStatusError(400, z.prettifyError(parsed.error));
  const { infoAssessment, fallbackReleaseDate } = parsed.data;

  let json: unknown;
  try {
    json = JSON.parse(infoAssessment);
  } catch (err) {
    throw new HttpStatusError(400, `infoAssessment is not valid JSON: ${(err as Error).message}`);
  }
  const assessment = AssessmentSchema.safeParse(json);
  if (!assessment.success) {
    throw new HttpStatusError(400, 'The assessment has no allowAccess rules to migrate.');
  }

  const migrated = migrateAssessmentJson(infoAssessment, fallbackReleaseDate);
  if (migrated) {
    return {
      infoAssessment: await formatJsonWithPrettier(migrated.json),
      errors: migrated.errors,
      notes: migrated.notes,
    };
  }
  // The converter returns only the result; running it again on the rules gives its reasons.
  const { errors, notes } = migrateAllowAccess(
    assessment.data.allowAccess as AssessmentAccessRuleJson[],
    fallbackReleaseDate,
  );
  return { infoAssessment: null, errors, notes };
}
