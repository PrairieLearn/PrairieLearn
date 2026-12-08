import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import { readExamGraceToken } from '../../src/lib/client/exam-grace.js';
import {
  type AssessmentInstanceTrpcClientOptions,
  createAssessmentInstanceTrpcClient,
} from '../../src/trpc/assessmentInstance/client.js';

import {
  createExamGraceStatusRequests,
  isExamGraceForbidden,
} from './lib/examGraceStatusRequests.js';

onDocumentReady(() => {
  const options = decodeData<AssessmentInstanceTrpcClientOptions>('exam-grace-overview-data');
  const client = createAssessmentInstanceTrpcClient(options);
  const requests = createExamGraceStatusRequests(
    client,
    readExamGraceToken(options.assessmentInstanceId),
  );
  const heading = document.getElementById('exam-grace-heading')!;
  const message = document.getElementById('exam-grace-message')!;
  const countdown = document.getElementById('exam-grace-countdown')!;
  const retry = document.getElementById('exam-grace-retry')!;
  let interval: number | undefined;
  let timeout: number | undefined;
  const ordinaryOverview = `/pl/course_instance/${options.courseInstanceId}/assessment_instance/${options.assessmentInstanceId}`;

  const clearTimers = () => {
    window.clearInterval(interval);
    window.clearTimeout(timeout);
  };
  const unavailable = () => {
    clearTimers();
    heading.textContent = 'Assessment is no longer available';
    message.textContent = 'Your exam session has ended. You can close this tab.';
    countdown.textContent = '';
  };
  const remainingAt = (end: string, serverNow: string, startedAt: number) =>
    Math.max(0, Date.parse(end) - Date.parse(serverNow) - (performance.now() - startedAt));

  const refresh = async () => {
    clearTimers();
    retry.classList.add('d-none');
    try {
      const { status, startedAt } = await requests.load();
      if (status.phase === 'untimed' || status.phase === 'active') {
        window.location.replace(ordinaryOverview);
      } else if (status.phase === 'grace') {
        heading.textContent = 'Save your work on other tabs';
        message.textContent =
          'Visit each open question tab to save any unsaved answers before the saving period ends.';
        const end = performance.now() + remainingAt(status.clientEnd, status.serverNow, startedAt);
        const tick = () => {
          countdown.textContent = `${Math.ceil(Math.max(0, end - performance.now()) / 1000)} seconds`;
        };
        tick();
        interval = window.setInterval(tick, 250);
        timeout = window.setTimeout(() => void refresh(), Math.max(0, end - performance.now()));
      } else if (status.source === 'prairietest') {
        unavailable();
      } else if (status.phase === 'finished') {
        window.location.replace(`${ordinaryOverview}?timeLimitExpired=true`);
      } else {
        heading.textContent = 'Finishing your exam';
        message.textContent = 'Please wait while your saved answers are finalized.';
        countdown.textContent = '';
        const remaining = remainingAt(status.serverEnd, status.serverNow, startedAt);
        if (remaining > 0) {
          timeout = window.setTimeout(() => void refresh(), remaining);
        } else {
          const finished = await requests.finish();
          if (finished.status === 'untimed' || finished.status === 'active') {
            window.location.replace(ordinaryOverview);
          } else if (finished.status === 'finished') {
            window.location.replace(`${ordinaryOverview}?timeLimitExpired=true`);
          } else {
            timeout = window.setTimeout(() => void refresh(), 2000);
          }
        }
      }
    } catch (error) {
      if (isExamGraceForbidden(error)) {
        unavailable();
        return;
      }
      heading.textContent = 'Unable to check your exam';
      message.textContent = 'The connection was interrupted. Please try again.';
      countdown.textContent = '';
      retry.classList.remove('d-none');
    }
  };
  retry.addEventListener('click', () => void refresh());
  void refresh();
});
