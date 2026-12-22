import { z } from 'zod';

import type { AllowAccessMigrationResult } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';
import { DatetimeLocalStringSchema } from '@prairielearn/zod';

import { migrateAllowAccessList } from '../../../lib/assessment-access-control/migration.js';
import { parseLocalDateTime } from '../../../lib/timezones.js';
import {
  type AssessmentAccessRuleJson,
  AssessmentAccessRuleJsonSchema,
} from '../../../schemas/infoAssessment.js';
import { parseJsonDate } from '../../../sync/course-db.js';

function isValidRuleDate(date: string) {
  if (!parseJsonDate(date)) return false;
  try {
    // Sync parses in the course timezone; any zone rejects the same strings, such as hour 24.
    parseLocalDateTime(date, 'UTC');
    return true;
  } catch {
    return false;
  }
}

const MigrationBodySchema = z.strictObject({
  allowAccess: z.array(
    AssessmentAccessRuleJsonSchema.superRefine((rule, ctx) => {
      for (const key of ['startDate', 'endDate'] as const) {
        const date = rule[key];
        if (date && !isValidRuleDate(date)) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'must be a valid YYYY-MM-DDTHH:MM:SS date',
          });
        }
      }
    }),
  ),
  fallbackReleaseDate: DatetimeLocalStringSchema.refine(
    isValidRuleDate,
    'must be a valid YYYY-MM-DDTHH:MM:SS date',
  ),
});

export function parseAndMigrateAllowAccess(input: unknown): AllowAccessMigrationResult {
  // Unlike parseRequestBody's generic message, Zod's says which rule or field is wrong, so the
  // agent can correct its request.
  const body = MigrationBodySchema.safeParse(input);
  if (!body.success) throw new HttpStatusError(400, z.prettifyError(body.error));
  // The converter gets the rules as sent, as the access page's migrate button does: the
  // schema's defaults would change how some rules convert.
  const allowAccess = (input as { allowAccess: AssessmentAccessRuleJson[] }).allowAccess;
  return migrateAllowAccessList(allowAccess, body.data.fallbackReleaseDate);
}
