import path from 'node:path';

import { type Course } from '../lib/db-types.js';
import { isDraftQid } from '../lib/draft-question.js';
import { validateShortName } from '../lib/short-name.js';
import { selectAssessmentPathsWithSyncErrors } from '../models/assessment.js';
import { AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { infoAssessment } from '../schemas/jsonSchemas.js';

import { getAssessmentQidsForValidation, loadInfoFile } from './course-db.js';
import { type InfoFile, stringifyErrors } from './infofile.js';

export function isQuestionQidEligibleForSync(qid: string): boolean {
  // The full loader stores QIDs in a plain object, where __proto__ sets the prototype.
  return validateShortName(qid).valid && !isDraftQid(qid) && qid !== '__proto__';
}

// A question change cannot fix the assessment file's syntax or schema.
export function hasUnchangedAssessmentJsonError(
  info: InfoFile<unknown> | null,
  recordedErrors: string,
) {
  return info?.jsonErrorKind != null && stringifyErrors(info) === recordedErrors;
}

export async function hasErroredAssessmentsReferencingQids(
  course: Course,
  qids: ReadonlySet<string>,
  {
    unreadable = 'ignore',
    onlySourcePublic = false,
  }: {
    unreadable?: 'ignore' | 'fallBack' | 'fallBackUnlessUnchanged';
    onlySourcePublic?: boolean;
  } = {},
): Promise<boolean> {
  const assessments = await selectAssessmentPathsWithSyncErrors(course.id);
  for (const assessment of assessments) {
    const info = await loadInfoFile({
      coursePath: course.path,
      schema: unreadable === 'fallBackUnlessUnchanged' ? infoAssessment : undefined,
      filePath: path.join(
        'courseInstances',
        assessment.course_instance_short_name,
        'assessments',
        assessment.assessment_short_name,
        'infoAssessment.json',
      ),
    });
    const parsed = AssessmentJsonSchema.safeParse(info?.data);
    if (!parsed.success) {
      if (unreadable === 'ignore') continue;
      if (
        unreadable === 'fallBackUnlessUnchanged' &&
        hasUnchangedAssessmentJsonError(info, assessment.sync_errors)
      ) {
        continue;
      }
      return true;
    }
    if (onlySourcePublic && !parsed.data.shareSourcePublicly) continue;
    if (getAssessmentQidsForValidation(parsed.data).some((qid) => qids.has(qid))) return true;
  }
  return false;
}
