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
  const examStart = Date.parse(config.context.deadline) - data.serverTimeLimitMS;
  const controller = initializeExamGrace(config, {
    onResume: (remainingMS) => {
      document.dispatchEvent(new Event('pl:workspace-exam-resumed'));
      startCountdown(remainingMS);
    },
  });

  function startCountdown(serverRemainingMS: number) {
    const countdown = new AbortController();
    const serverTimeLimitMS = Date.parse(config.context.deadline) - examStart;
    initializeExamTimeLimitCountdown(
      { ...data, serverRemainingMS, serverTimeLimitMS },
      {
        signal: countdown.signal,
        serverClock: controller.serverClock,
        onExpire: () => {
          if (countdown.signal.aborted) return;
          countdown.abort();
          document.dispatchEvent(new Event('pl:workspace-exam-expired'));
          void controller.expire({
            variantId: config.variantId,
            hasWorkspaceFiles: data.hasWorkspaceFiles,
          });
        },
        onServerUpdate: (context) => {
          if (!countdown.signal.aborted) void controller.refreshContext(context);
        },
      },
    );
  }
  startCountdown(controller.serverClock.remainingEditingMS(config.context.deadline));
});
