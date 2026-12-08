import { TRPCClientError } from '@trpc/client';

import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import {
  type ExamGraceClientContext,
  readExamGraceToken,
  rememberExamGraceToken,
} from '../../../src/lib/client/exam-grace.js';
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
  options: AssessmentInstanceTrpcClientOptions & { token?: string },
  {
    container,
    heading,
    tabs,
    onActive,
    savedMessage,
    graceHeading = 'Time limit expired',
    graceMessage = 'Your exam time has ended.',
  }: {
    container: HTMLElement;
    heading: HTMLElement;
    tabs: ReturnType<typeof initializeExamGraceTabs>;
    onActive?: (context: ExamGraceClientContext, remainingMS: number) => void;
    graceHeading?: string;
    graceMessage?: string;
    savedMessage?: string;
  },
) {
  const client = createAssessmentInstanceTrpcClient(options);
  let token = options.token ?? readExamGraceToken(options.assessmentInstanceId);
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

  const refreshContext = async () => {
    const context = await client.examGrace.context.query();
    rememberExamGraceToken(context);
    return context;
  };
  const showRetry = () => {
    heading.textContent = 'Unable to check your exam';
    message.textContent = 'The connection was interrupted. Please try again.';
    countdownRow.hidden = true;
    retry.hidden = false;
  };
  const refresh = async () => {
    clearTimers();
    retry.hidden = true;
    try {
      let context: ExamGraceClientContext | undefined;
      if (!token) {
        context = await refreshContext();
        token = context.token;
      }
      let startedAt = performance.now();
      let status;
      try {
        status = await client.examGrace.status.query({ token });
      } catch (error) {
        if (!(error instanceof TRPCClientError) || error.data?.code !== 'FORBIDDEN') throw error;
        // A proctor may have restored access by extending the exam deadline.
        context = await refreshContext();
        token = context.token;
        startedAt = performance.now();
        status = await client.examGrace.status.query({ token });
      }
      if (status.phase === 'active') {
        if (!onActive) {
          navigate(ordinaryOverview);
          return;
        }
        context ??= await refreshContext();
        const remainingMS = remainingAt(status.deadline, status.serverNow, startedAt);
        if (context.canSave && context.deadline === status.deadline && remainingMS > 0) {
          onActive(context, remainingMS);
        } else {
          showRetry();
        }
        return;
      } else if (status.phase === 'grace') {
        heading.textContent = graceHeading;
        message.textContent = savedMessage ?? graceMessage;
        countdownRow.hidden = false;
        const end = performance.now() + remainingAt(status.clientEnd, status.serverNow, startedAt);
        const tick = () => {
          countdown.textContent = `${Math.ceil(Math.max(0, end - performance.now()) / 1000)} seconds`;
        };
        tick();
        interval = window.setInterval(tick, 250);
        const remaining = Math.max(0, end - performance.now());
        // An ungraded workspace has no Save action that could discover a short extension.
        timeout = window.setTimeout(
          () => void refresh(),
          onActive ? Math.min(remaining, 2000) : remaining,
        );
      } else if (status.source === 'prairietest') {
        unavailable();
      } else if (status.phase === 'finished') {
        navigate(`${ordinaryOverview}?timeLimitExpired=true`);
      } else {
        heading.textContent = 'Finishing your exam';
        message.textContent = [savedMessage, 'Please wait while your saved answers are finalized.']
          .filter(Boolean)
          .join(' ');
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
      showRetry();
    }
  };
  retry.addEventListener('click', () => void refresh());
  updatePendingQuestions();
  void refresh();

  return { updatePendingQuestions };
}
