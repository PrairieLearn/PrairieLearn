import { QuestionPreviewResponseSchema } from '@prairielearn/course-agent-types';

import type { PrairieLearnContext } from './prairielearn.js';
import { requestPreview } from './preview-request.js';

export async function resolveQuestionPreview(
  context: PrairieLearnContext,
  question: string,
  signal: AbortSignal,
) {
  const preview = await requestPreview(
    context,
    'preview_question',
    { question },
    QuestionPreviewResponseSchema,
    signal,
  );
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
  return { path: preview.previewPath, text: lines.join('\n') };
}
