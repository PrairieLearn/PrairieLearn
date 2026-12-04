import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & { examGrace: ExamGraceClientConfig; hasWorkspaceFiles?: boolean }
  >('time-limit-data');
  const controller = initializeExamGrace(data.examGrace, {
    onResume: (remainingMS) => startCountdown(remainingMS),
  });
  function startCountdown(remainingMS = data.serverRemainingMS) {
    const abortController = new AbortController();
    initializeExamTimeLimitCountdown(
      { ...data, serverRemainingMS: remainingMS },
      {
        signal: abortController.signal,
        onExpire: () => {
          abortController.abort();
          controller.expire({ hasWorkspaceFiles: data.hasWorkspaceFiles });
        },
        onServerUpdate: () => {
          void controller.refreshContext();
        },
      },
    );
  }
  startCountdown();
});
