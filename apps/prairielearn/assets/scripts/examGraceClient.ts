import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & { examGrace: ExamGraceClientConfig; hasWorkspaceFiles?: boolean }
  >('time-limit-data');
  const examStart = Date.parse(data.examGrace.context.deadline) - data.serverTimeLimitMS;
  const controller = initializeExamGrace(data.examGrace, { onResume: startCountdown });

  function startCountdown(serverRemainingMS: number) {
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
          void controller.expire({ hasWorkspaceFiles: data.hasWorkspaceFiles });
        },
        onServerUpdate: (context) => {
          if (!abortController.signal.aborted) void controller.refreshContext(context);
        },
      },
    );
  }
  startCountdown(controller.serverClock.remainingEditingMS(data.examGrace.context.deadline));
});
