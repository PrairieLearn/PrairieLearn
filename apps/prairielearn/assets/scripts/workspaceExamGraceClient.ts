import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { ExamGraceClientConfig } from '../../src/lib/client/exam-grace.js';
import { createAssessmentInstanceTrpcClient } from '../../src/trpc/assessmentInstance/client.js';

import { initializeExamGrace } from './lib/examGrace.js';
import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  const data = decodeData<
    ExamTimeLimitData & { examGrace: ExamGraceClientConfig & { variantId: string } }
  >('time-limit-data');
  const config = data.examGrace;
  const controller = initializeExamGrace(config);
  const client = createAssessmentInstanceTrpcClient({
    ...config.context,
    csrfToken: config.csrfToken,
  });
  const countdown = new AbortController();
  initializeExamTimeLimitCountdown(data, {
    signal: countdown.signal,
    onExpire: () => {
      countdown.abort();
      document.dispatchEvent(new Event('pl:workspace-exam-expired'));
      controller.expire({
        variantId: config.variantId,
        forceSave: true,
        workspaceOnly: true,
        save: (saveId) =>
          client.examGrace.saveWorkspace.mutate({ token: config.context.token, saveId }),
      });
    },
    onServerUpdate: () => void controller.refreshContext(),
  });
});
