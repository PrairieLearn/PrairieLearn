import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & { examGrace: ExamGraceClientConfig; hasWorkspace?: boolean }
  >('time-limit-data');
  const controller = initializeExamGrace(data.examGrace);
  const abortController = new AbortController();
  initializeExamTimeLimitCountdown(data, {
    signal: abortController.signal,
    onExpire: () => {
      abortController.abort();
      controller.expire({ forceSave: data.hasWorkspace, workspaceOnly: data.hasWorkspace });
    },
    onServerUpdate: () => {
      void controller.refreshContext();
    },
  });
});
