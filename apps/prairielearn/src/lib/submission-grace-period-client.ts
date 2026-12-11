import { generateCsrfToken } from '../middlewares/csrfToken.js';

import {
  type SubmissionGracePeriodClientConfig,
  getStudentAssessmentInstanceUrl,
} from './client/submission-grace-period.js';
import type { ResLocalsForPage } from './res-locals.js';
import { isSubmissionGracePeriodEnabled } from './submission-grace-period-context.js';

export async function createSubmissionGracePeriodClientConfig(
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
): Promise<SubmissionGracePeriodClientConfig | null> {
  const remaining = locals.assessment_instance_remaining_ms;
  if (
    locals.assessment.type !== 'Exam' ||
    !locals.assessment_instance.open ||
    !locals.authz_result.authorized_edit ||
    !locals.authz_result.active ||
    remaining === null ||
    remaining <= 0 ||
    !(await isSubmissionGracePeriodEnabled(locals))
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
      url: `${overviewUrl}/submission_grace_period`,
      authnUserId: locals.authn_user.id,
    }),
  };
}
