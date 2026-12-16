import {
  QuestionPreviewResponseSchema,
  normalizeQuestionQid,
} from '@prairielearn/course-agent-types';

import { buildPlTargetUrl } from '../browser/preview-requests.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 30_000;

export async function resolveQuestionPreview(context: PrairieLearnContext, question: string) {
  if (!context.courseId) {
    throw new Error('Question previews are unavailable. Reload the PrairieLearn page.');
  }
  const qid = normalizeQuestionQid(question);
  if (!qid) throw new Error('Provide a question directory path under questions/.');

  const target = buildPlTargetUrl(
    context.plUrl,
    `/pl/course/${context.courseId}/course_agent/tools/preview_question`,
  );
  const response = await fetch(target, {
    method: 'POST',
    headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: qid }),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) throw new Error((await errorMessage(response)) || `HTTP ${response.status}`);

  const preview = QuestionPreviewResponseSchema.parse(await response.json());
  const lines = [
    `Question: ${preview.qid}${preview.title ? ` (${preview.title})` : ''}`,
    'This preview shows the version synced to PrairieLearn. Save and sync pending changes before verifying them.',
  ];
  if (preview.syncErrors) {
    lines.push(`Sync errors:\n${preview.syncErrors}`);
  }
  if (preview.syncWarnings) {
    lines.push(`Sync warnings:\n${preview.syncWarnings}`);
  }
  if (preview.diagnostics.length > 0) {
    lines.push(
      'HTML lint diagnostics:',
      ...preview.diagnostics.map(
        (d) => `  line ${d.line}:${d.column} [${d.severity}] ${d.message}`,
      ),
    );
  }
  return { path: preview.previewPath, assetsPrefix: preview.assetsPrefix, text: lines.join('\n') };
}
