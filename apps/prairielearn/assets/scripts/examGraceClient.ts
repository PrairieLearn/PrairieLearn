import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & {
      examGrace: ExamGraceClientConfig;
      workspaceVariantId?: string;
      hasWorkspaceFiles?: boolean;
    }
  >('time-limit-data');
  const controller = initializeExamGrace(data.examGrace, {
    onResume: data.workspaceVariantId ? () => window.location.reload() : startCountdown,
  });
  const examStart = Date.parse(data.examGrace.context.deadline) - data.serverTimeLimitMS;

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
    const serverTimeLimitMS = Date.parse(data.examGrace.context.deadline) - examStart;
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
        onServerUpdate: (context) => {
          if (abortController.signal.aborted) return;
          if (context === 'untimed') {
            abortController.abort();
            removeCountdown();
            return;
          }
          void controller.refreshContext(context);
        },
      },
    );
  }
  startCountdown(controller.serverClock.remainingEditingMS(data.examGrace.context.deadline));
});
