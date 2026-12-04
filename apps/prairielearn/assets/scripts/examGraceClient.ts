import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<ExamTimeLimitData & { examGrace: ExamGraceClientConfig }>(
    'time-limit-data',
  );
  const controller = initializeExamGrace(data.examGrace);
  const examStart = Date.parse(data.examGrace.context.deadline) - data.serverTimeLimitMS;

  function startCountdown(serverRemainingMS: number) {
    const abortController = new AbortController();
    const serverTimeLimitMS = Date.parse(data.examGrace.context.deadline) - examStart;
    initializeExamTimeLimitCountdown(
      { ...data, serverRemainingMS, serverTimeLimitMS },
      {
        signal: abortController.signal,
        onExpire: async () => {
          if (abortController.signal.aborted) return;
          abortController.abort();
          const remainingMS = await controller.expire();
          if (remainingMS !== undefined) startCountdown(remainingMS);
        },
        onServerUpdate: () => {
          if (!abortController.signal.aborted) void controller.refreshContext();
        },
      },
    );
  }
  startCountdown(data.serverRemainingMS);
});
