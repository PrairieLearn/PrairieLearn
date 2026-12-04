import { migrateAllowAccess } from '../../../lib/assessment-access-control/migration.js';
import type { AccessControlJsonInput } from '../../../schemas/accessControl.js';
import type { AssessmentAccessRuleJson } from '../../../schemas/infoAssessment.js';

/**
 * Converts an assessment's legacy `allowAccess` rules to the `accessControl` array that replaces
 * them, with the converter behind the assessment access page's migrate button. When there are
 * errors, the rules can't be converted automatically and `accessControl` is null.
 */
export function migrateAssessmentAllowAccess({
  allowAccess,
  fallbackReleaseDate,
}: {
  allowAccess: AssessmentAccessRuleJson[];
  fallbackReleaseDate: string;
}): { accessControl: AccessControlJsonInput[] | null; errors: string[]; notes: string[] } {
  // Matches migrateAssessmentJson: no rules grant no access, and neither does an empty array.
  if (allowAccess.length === 0) return { accessControl: [], errors: [], notes: [] };
  const { accessControl, errors, notes } = migrateAllowAccess(allowAccess, fallbackReleaseDate);
  return {
    accessControl: errors.length === 0 && accessControl ? [accessControl] : null,
    errors,
    notes,
  };
}
