import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & {
      examGrace: ExamGraceClientConfig & { variantId: string };
      hasWorkspaceFiles: boolean;
    }
  >('time-limit-data');
  const config = data.examGrace;
  const controller = initializeExamGrace(config, {
    onResume: (remainingMS) => {
      document.dispatchEvent(new Event('pl:workspace-exam-resumed'));
      startCountdown(remainingMS);
    },
  });

  const startCountdown = (remainingMS = data.serverRemainingMS) => {
    const countdown = new AbortController();
    initializeExamTimeLimitCountdown(
      { ...data, serverRemainingMS: remainingMS },
      {
        signal: countdown.signal,
        onExpire: () => {
          countdown.abort();
          document.dispatchEvent(new Event('pl:workspace-exam-expired'));
          controller.expire({
            variantId: config.variantId,
            hasWorkspaceFiles: data.hasWorkspaceFiles,
          });
        },
        onServerUpdate: () => void controller.refreshContext(),
      },
    );
  };
  startCountdown();
});
