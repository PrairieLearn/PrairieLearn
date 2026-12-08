import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import type { ExamGraceClientConfig } from './client/exam-grace.js';
import { getAssessmentInstanceTrpcUrl } from './client/url.js';
import { config } from './config.js';
import { createExamGraceContext } from './exam-grace-context.js';

export async function createExamGraceClientConfig(
  locals: Parameters<typeof createExamGraceContext>[0],
): Promise<ExamGraceClientConfig | null> {
  const context = await createExamGraceContext(locals);
  if (!context || context === 'untimed' || !context.canSave) return null;
  return {
    context,
    serverNow: locals.req_date.toISOString(),
    csrfToken: generatePrefixCsrfToken(
      { url: getAssessmentInstanceTrpcUrl(context), authn_user_id: locals.authn_user.id },
      config.secretKey,
    ),
  };
}
