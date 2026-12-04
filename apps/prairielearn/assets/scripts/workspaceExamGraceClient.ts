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
  const controller = initializeExamGrace(config);
  const countdown = new AbortController();
  initializeExamTimeLimitCountdown(data, {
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
  });
});
