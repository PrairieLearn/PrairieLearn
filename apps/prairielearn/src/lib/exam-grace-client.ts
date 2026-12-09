import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import type { ExamGraceClientConfig } from './client/exam-grace.js';
import { getAssessmentInstanceTrpcUrl } from './client/url.js';
import { config } from './config.js';
import { isExamGraceEnabled } from './exam-grace-context.js';
import type { ResLocalsForPage } from './res-locals.js';

export async function createExamGraceClientConfig(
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
): Promise<ExamGraceClientConfig | null> {
  const remaining = locals.assessment_instance_remaining_ms;
  if (
    locals.assessment.type !== 'Exam' ||
    !locals.assessment_instance.open ||
    !locals.authz_result.authorized_edit ||
    !locals.authz_result.active ||
    remaining === null ||
    remaining <= 0 ||
    !(await isExamGraceEnabled(locals))
  ) {
    return null;
  }
  const ids = {
    assessmentInstanceId: locals.assessment_instance.id,
    courseInstanceId: locals.course_instance.id,
  };
  return {
    ...ids,
    deadline: new Date(locals.req_date.getTime() + remaining).toISOString(),
    serverNow: locals.req_date.toISOString(),
    csrfToken: generatePrefixCsrfToken(
      { url: getAssessmentInstanceTrpcUrl(ids), authn_user_id: locals.authn_user.id },
      config.secretKey,
    ),
  };
}
