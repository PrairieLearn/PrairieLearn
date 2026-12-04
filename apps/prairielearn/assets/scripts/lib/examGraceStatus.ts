import { TRPCClientError } from '@trpc/client';

import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import { getExamGraceStorageKey } from '../../../src/lib/client/exam-grace.js';
import {
  type AssessmentInstanceTrpcClientOptions,
  createAssessmentInstanceTrpcClient,
} from '../../../src/trpc/assessmentInstance/client.js';

import type { initializeExamGraceTabs } from './examGraceTabs.js';

export function renderExamGracePendingTabs(container: HTMLElement, questions: string[]) {
  const section = container.querySelector<HTMLElement>('[data-grace-pending-tabs]')!;
  section.hidden = questions.length === 0;
  container
    .querySelector('[data-grace-pending-questions]')!
    .replaceChildren(
      ...questions.map((label) => parseHTMLElement(document, html`<li>${label}</li>`)),
    );
}

export function initializeExamGraceStatus(
  options: AssessmentInstanceTrpcClientOptions,
  {
    container,
    heading,
    tabs,
    graceHeading = 'Time limit expired',
    graceMessage = 'Your exam time has ended.',
  }: {
    container: HTMLElement;
    heading: HTMLElement;
    tabs: ReturnType<typeof initializeExamGraceTabs>;
    graceHeading?: string;
    graceMessage?: string;
  },
) {
  const client = createAssessmentInstanceTrpcClient(options);
  const storageKey = getExamGraceStorageKey(options.assessmentInstanceId);
  let token = sessionStorage.getItem(storageKey);
  const message = container.querySelector<HTMLElement>('#exam-grace-message')!;
  const countdown = container.querySelector<HTMLElement>('#exam-grace-countdown')!;
  const countdownRow = container.querySelector<HTMLElement>('[data-grace-status-countdown]')!;
  const retry = container.querySelector<HTMLButtonElement>('#exam-grace-retry')!;
  let interval: number | undefined;
  let timeout: number | undefined;
  let showPendingQuestions = true;
  const ordinaryOverview = `/pl/course_instance/${options.courseInstanceId}/assessment_instance/${options.assessmentInstanceId}`;

  const updatePendingQuestions = () => {
    renderExamGracePendingTabs(container, showPendingQuestions ? tabs.getPendingQuestions() : []);
  };
  const clearTimers = () => {
    window.clearInterval(interval);
    window.clearTimeout(timeout);
  };
  const navigate = (url: string) => {
    skipNextFormConfirmation();
    window.location.replace(url);
  };
  const unavailable = () => {
    clearTimers();
    heading.textContent = 'Assessment is no longer available';
    message.textContent = 'Your exam session has ended. You can close this tab.';
    countdownRow.hidden = true;
    showPendingQuestions = false;
    updatePendingQuestions();
  };
  const remainingAt = (end: string, serverNow: string, startedAt: number) =>
    Math.max(0, Date.parse(end) - Date.parse(serverNow) - (performance.now() - startedAt));

  const refresh = async () => {
    clearTimers();
    retry.hidden = true;
    try {
      if (!token) {
        const context = await client.examGrace.context.query();
        token = context.token;
        sessionStorage.setItem(storageKey, token);
      }
      const startedAt = performance.now();
      let status;
      try {
        status = await client.examGrace.status.query({ token });
      } catch (error) {
        if (!(error instanceof TRPCClientError) || error.data?.code !== 'FORBIDDEN') throw error;
        // A proctor may have restored access by extending the exam deadline.
        const context = await client.examGrace.context.query();
        token = context.token;
        sessionStorage.setItem(storageKey, token);
        status = await client.examGrace.status.query({ token });
      }
      if (status.phase === 'active') {
        navigate(ordinaryOverview);
      } else if (status.phase === 'grace') {
        heading.textContent = graceHeading;
        message.textContent = graceMessage;
        countdownRow.hidden = false;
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
        navigate(`${ordinaryOverview}?timeLimitExpired=true`);
      } else {
        heading.textContent = 'Finishing your exam';
        message.textContent = 'Please wait while your saved answers are finalized.';
        countdownRow.hidden = true;
        const remaining = remainingAt(status.serverEnd, status.serverNow, startedAt);
        if (remaining > 0) {
          timeout = window.setTimeout(() => void refresh(), remaining);
        } else {
          const finished = await client.examGrace.finish.mutate({ token });
          if (finished.status === 'finished') {
            navigate(`${ordinaryOverview}?timeLimitExpired=true`);
          } else {
            timeout = window.setTimeout(() => void refresh(), 2000);
          }
        }
      }
      updatePendingQuestions();
    } catch (error) {
      if (error instanceof TRPCClientError && error.data?.code === 'FORBIDDEN') {
        unavailable();
        return;
      }
      heading.textContent = 'Unable to check your exam';
      message.textContent = 'The connection was interrupted. Please try again.';
      countdownRow.hidden = true;
      retry.hidden = false;
    }
  };
  retry.addEventListener('click', () => void refresh());
  updatePendingQuestions();
  void refresh();

  return { updatePendingQuestions };
}
