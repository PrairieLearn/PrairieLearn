import { executeScripts, parseHTMLElement } from '@prairielearn/browser-utils';

const INSTANCE_QUESTION_GRADING_PANEL_UPDATE_EVENT = 'instance-question-grading-panel-update';

export interface InstanceQuestionGradingPanelUpdate<T> {
  gradingPanelProps: T;
  preserveValues: boolean;
}

interface DocumentWithGradingPanelUpdate extends Document {
  prairieLearnLatestGradingPanelUpdate?: InstanceQuestionGradingPanelUpdate<unknown>;
}

export function replaceSubmissionPanel({
  submissionId,
  submissionPanel,
}: {
  submissionId?: string;
  submissionPanel?: string;
}) {
  if (!submissionId || !submissionPanel) return;
  const previous = document.getElementById(`submission-${submissionId}`);
  if (!previous) return;
  const panel = parseHTMLElement<HTMLElement>(document, submissionPanel);
  previous.replaceWith(panel);
  executeScripts(panel);
  return panel;
}

// An AI job or rubric edit can finish before every grading-page island has hydrated.
// Retain the latest update so each subscriber receives it when it mounts.
export function dispatchInstanceQuestionGradingPanelUpdate<T>(
  detail: InstanceQuestionGradingPanelUpdate<T>,
): void {
  const target = document as DocumentWithGradingPanelUpdate;
  target.prairieLearnLatestGradingPanelUpdate = detail;
  document.dispatchEvent(new CustomEvent(INSTANCE_QUESTION_GRADING_PANEL_UPDATE_EVENT, { detail }));
}

export function subscribeToInstanceQuestionGradingPanelUpdates<T>(
  callback: (detail: InstanceQuestionGradingPanelUpdate<T>) => void,
): () => void {
  const target = document as DocumentWithGradingPanelUpdate;
  const handleUpdate = (event: Event) => {
    callback((event as CustomEvent<InstanceQuestionGradingPanelUpdate<T>>).detail);
  };

  document.addEventListener(INSTANCE_QUESTION_GRADING_PANEL_UPDATE_EVENT, handleUpdate);
  const latest = target.prairieLearnLatestGradingPanelUpdate;
  if (latest) callback(latest as InstanceQuestionGradingPanelUpdate<T>);

  return () =>
    document.removeEventListener(INSTANCE_QUESTION_GRADING_PANEL_UPDATE_EVENT, handleUpdate);
}
