import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { SubmissionGracePeriodClientConfig } from '../../src/lib/client/submission-grace-period.js';

import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';
import { initializeSubmissionGrace } from './lib/submissionGrace.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & {
      submissionGrace: SubmissionGracePeriodClientConfig;
      workspaceVariantId?: string;
      hasWorkspaceFiles?: boolean;
    }
  >('time-limit-data');
  const controller = initializeSubmissionGrace(data.submissionGrace, {
    onResume: data.workspaceVariantId ? () => window.location.reload() : startCountdown,
  });
  const examStart = Date.parse(data.submissionGrace.deadline) - data.serverTimeLimitMS;

  function removeCountdown() {
    document.getElementById('examCountdown')?.remove();
    document.getElementById('popup-examTimeout')?.remove();
    document.getElementById('popup-updateFail')?.remove();
  }

  function startCountdown(serverRemainingMS: number | null) {
    if (serverRemainingMS === null) {
      removeCountdown();
      return;
    }
    const abortController = new AbortController();
    const serverTimeLimitMS = Date.parse(data.submissionGrace.deadline) - examStart;
    initializeExamTimeLimitCountdown(
      { ...data, serverRemainingMS, serverTimeLimitMS },
      {
        signal: abortController.signal,
        serverClock: controller.serverClock,
        onExpire: () => {
          if (abortController.signal.aborted) return;
          abortController.abort();
          if (data.workspaceVariantId) {
            document.dispatchEvent(new Event('pl:workspace-exam-expired'));
          }
          void controller.expire({
            workspaceVariantId: data.workspaceVariantId,
            hasWorkspaceFiles: data.hasWorkspaceFiles,
          });
        },
        onServerUpdate: (deadline) => {
          if (abortController.signal.aborted) return;
          if (deadline === null) {
            abortController.abort();
            removeCountdown();
            return;
          }
          data.submissionGrace.deadline = deadline;
        },
      },
    );
  }
  startCountdown(controller.serverClock.remainingEditingMS(data.submissionGrace.deadline));
});
