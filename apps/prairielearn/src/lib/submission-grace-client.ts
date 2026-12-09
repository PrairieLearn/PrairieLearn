import { generateCsrfToken } from '../middlewares/csrfToken.js';

import {
  type SubmissionGraceClientConfig,
  getStudentAssessmentInstanceUrl,
} from './client/submission-grace.js';
import type { ResLocalsForPage } from './res-locals.js';
import { isSubmissionGraceEnabled } from './submission-grace-context.js';

export async function createSubmissionGraceClientConfig(
  locals: Pick<
    ResLocalsForPage<'assessment-instance'>,
    | 'course'
    | 'course_instance'
    | 'user'
    | 'authn_user'
    | 'assessment'
    | 'assessment_instance'
    | 'assessment_instance_remaining_ms'
    | 'authz_result'
    | 'req_date'
  >,
): Promise<SubmissionGraceClientConfig | null> {
  const remaining = locals.assessment_instance_remaining_ms;
  if (
    locals.assessment.type !== 'Exam' ||
    !locals.assessment_instance.open ||
    !locals.authz_result.authorized_edit ||
    !locals.authz_result.active ||
    remaining === null ||
    remaining <= 0 ||
    !(await isSubmissionGraceEnabled(locals))
  ) {
    return null;
  }
  const overviewUrl = getStudentAssessmentInstanceUrl({
    assessmentInstanceId: locals.assessment_instance.id,
    courseInstanceId: locals.course_instance.id,
  });
  return {
    overviewUrl,
    deadline: new Date(locals.req_date.getTime() + remaining).toISOString(),
    serverNow: locals.req_date.toISOString(),
    csrfToken: generateCsrfToken({
      url: `${overviewUrl}/grace`,
      authnUserId: locals.authn_user.id,
    }),
  };
}
