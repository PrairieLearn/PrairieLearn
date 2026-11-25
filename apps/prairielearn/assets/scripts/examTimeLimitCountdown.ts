import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import { type ExamTimeLimitData, initializeExamTimeLimitCountdown } from './lib/examTimeLimit.js';

onDocumentReady(() => {
  initializeExamTimeLimitCountdown(decodeData<ExamTimeLimitData>('time-limit-data'));
});
