import { SubmissionPreviewResponseSchema } from '@prairielearn/course-agent-types';

import { buildPlTargetUrl } from '../browser/preview-requests.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 30_000;

export interface SubmissionPreviewTarget {
  instance_question_id?: string;
  submission_id?: string;
}

export async function resolveSubmissionPreview(
  context: PrairieLearnContext,
  targetRequest: SubmissionPreviewTarget,
) {
  if (!context.courseId) {
    throw new Error('Submission previews are unavailable. Reload the PrairieLearn page.');
  }

  const target = buildPlTargetUrl(
    context.plUrl,
    `/pl/course/${context.courseId}/course_agent/tools/preview_submission`,
  );
  const response = await fetch(target, {
    method: 'POST',
    headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
    body: JSON.stringify(targetRequest),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) throw new Error((await errorMessage(response)) || `HTTP ${response.status}`);

  const preview = SubmissionPreviewResponseSchema.parse(await response.json());
  const questionLabel = preview.qid
    ? `${preview.qid}${preview.title ? ` (${preview.title})` : ''}`
    : (preview.title ?? 'Question');
  const assessmentLabel = preview.assessmentTid
    ? `${preview.courseInstanceShortName} / ${preview.assessmentTid}`
    : preview.courseInstanceShortName;
  const lines = [
    `Question: ${questionLabel}`,
    `Location: ${assessmentLabel} · instance_question ${preview.instanceQuestionId} · submission ${preview.submissionId}`,
    'Student submission opened read-only in manual grading view.',
  ];
  return {
    path: preview.previewPath,
    assetsPrefix: preview.assetsPrefix,
    text: lines.join('\n'),
  };
}
