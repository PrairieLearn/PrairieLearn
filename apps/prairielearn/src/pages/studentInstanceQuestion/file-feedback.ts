import type { Assessment, AssessmentInstance, AssessmentQuestion } from '../../lib/db-types.js';
import { features } from '../../lib/features/index.js';

interface FeedbackAccess {
  authz_result: { show_closed_assessment_score: boolean };
  assessment: Pick<Assessment, 'type'>;
  assessment_instance: Pick<AssessmentInstance, 'open'>;
  assessment_question: Pick<AssessmentQuestion, 'allow_real_time_grading'>;
}

/** The instance-question middleware already checked ownership and access to the question itself. */
export async function canViewFileFeedback(
  locals: FeedbackAccess & Parameters<typeof features.enabledFromLocals>[1],
) {
  if (!locals.authz_result.show_closed_assessment_score) return false;
  if (
    locals.assessment.type === 'Exam' &&
    locals.assessment_instance.open &&
    !locals.assessment_question.allow_real_time_grading
  ) {
    return false;
  }
  return await features.enabledFromLocals('submission-file-annotations', locals);
}
