import {
  QuestionPreviewResponseSchema,
  normalizeQuestionQid,
} from '@prairielearn/course-agent-types';

import type { ToolReply } from '../sandbox/codex.js';
import { PREVIEW_ORIGIN, buildPlTargetUrl } from '../sandbox/preview-requests.js';
import type { CourseSandbox, CourseSource } from '../sandbox/sandbox.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

const REQUEST_TIMEOUT_MS = 30_000;

export async function previewQuestion({
  context,
  sandbox,
  source,
  question,
  previewAvailable = true,
  onAssetsPrefix,
}: {
  context: PrairieLearnContext;
  sandbox: DurableObjectStub<CourseSandbox>;
  source: CourseSource;
  question: string;
  previewAvailable?: boolean;
  onAssetsPrefix?: (assetsPrefix: string) => Promise<void>;
}): Promise<ToolReply> {
  if (!context.courseId) {
    return {
      success: false,
      text: 'Question previews are unavailable. Reload the PrairieLearn page.',
    };
  }
  if (!previewAvailable) {
    return {
      success: false,
      text: 'Question previews are unavailable in this sandbox session. Start a new conversation to preview questions in the browser.',
    };
  }
  const qid = normalizeQuestionQid(question);
  if (!qid) {
    return { success: false, text: 'Provide a question directory path under questions/.' };
  }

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

  if (response.status >= 300 && response.status < 400) {
    return {
      success: false,
      text: 'Question previews are not available on this PrairieLearn server yet.',
    };
  }

  if (!response.ok) {
    const message = (await errorMessage(response)) || `HTTP ${response.status}`;
    if (response.status === 404 && !message.includes('no synced question')) {
      return {
        success: false,
        text: 'Question previews are not available on this PrairieLearn server yet.',
      };
    }
    if (response.status === 404) {
      const unsaved = await sandbox
        .hasUnsavedPathChanges(source, `questions/${qid}`)
        .catch(() => false);
      if (unsaved) {
        return {
          success: false,
          text: `PrairieLearn does not have a synced question named "${qid}" yet, and questions/${qid} has unsaved changes in your checkout. Save and sync the changes with request_changes first, then preview it.`,
        };
      }
    }
    return { success: false, text: message };
  }

  const preview = QuestionPreviewResponseSchema.parse(await response.json());
  if (preview.assetsPrefix && preview.assetsPrefix !== '/assets') {
    await onAssetsPrefix?.(preview.assetsPrefix);
  }

  const unsavedChanges = await sandbox
    .hasUnsavedPathChanges(source, `questions/${preview.qid}`, preview.commitHash ?? undefined)
    .catch(() => false);

  const lines = [
    `Preview URL: ${PREVIEW_ORIGIN}${preview.previewPath}`,
    `Question: ${preview.qid}${preview.title ? ` (${preview.title})` : ''}`,
    unsavedChanges
      ? `Checkout status: questions/${preview.qid} has unsaved edits in your checkout. This preview renders the version currently synced in PrairieLearn; save and sync with request_changes first to preview new edits.`
      : 'Checkout status: Synced with your checkout.',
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
  lines.push(
    'Open this URL with `agent-browser open "<url>"` to inspect the rendered page, test answers with Save & Grade, try New variant, check `agent-browser errors` / `agent-browser console`, or capture a screenshot with `agent-browser screenshot` and inspect the PNG.',
  );

  return { success: true, text: lines.join('\n') };
}
