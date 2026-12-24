import { SubmissionPreviewResponseSchema } from '@prairielearn/course-agent-types';

import type { PreviewSubmissionRequest } from '../sandbox/codex.js';

import type { PrairieLearnContext } from './prairielearn.js';
import { requestPreview } from './preview-request.js';

export async function resolveSubmissionPreview(
  context: PrairieLearnContext,
  target: PreviewSubmissionRequest,
  signal: AbortSignal,
) {
  const preview = await requestPreview(
    context,
    'preview_submission',
    target,
    SubmissionPreviewResponseSchema,
    signal,
  );
  const location = [preview.courseInstanceShortName, preview.assessmentTid]
    .filter(Boolean)
    .join(' / ');
  return {
    path: preview.previewPath,
    text: [
      `Question: ${preview.qid}${preview.title ? ` (${preview.title})` : ''}`,
      `Location: ${location} · instance_question ${preview.instanceQuestionId} · submission ${preview.submissionId}`,
      'Student submission opened read-only, as graders see it.',
    ].join('\n'),
  };
}
