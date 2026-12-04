import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import type { AssessmentInstanceTrpcClientOptions } from '../../src/trpc/assessmentInstance/client.js';

import { initializeExamGraceStatus } from './lib/examGraceStatus.js';
import { initializeExamGraceTabs } from './lib/examGraceTabs.js';

onDocumentReady(() => {
  const options = decodeData<AssessmentInstanceTrpcClientOptions>('exam-grace-overview-data');
  const tabs = initializeExamGraceTabs(options.assessmentInstanceId, () =>
    status.updatePendingQuestions(),
  );
  const status = initializeExamGraceStatus(options, {
    container: document.querySelector<HTMLElement>('[data-exam-grace-status]')!,
    heading: document.getElementById('exam-grace-heading')!,
    tabs,
  });
});
