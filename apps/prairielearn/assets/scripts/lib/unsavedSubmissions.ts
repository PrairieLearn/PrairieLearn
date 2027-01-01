import { TRPCClientError } from '@trpc/client';

import { getQuestionFormData, isQuestionFormDirty } from '../../../src/lib/client/question-form.js';
import {
  type InstanceQuestionTrpcClientOptions,
  createInstanceQuestionTrpcClient,
} from '../../../src/trpc/instanceQuestion/client.js';

export function initializeUnsavedSubmissions(
  form: HTMLFormElement,
  config: InstanceQuestionTrpcClientOptions & { uuid: string; discardUrl: string },
): () => void {
  const client = createInstanceQuestionTrpcClient(config);
  const banner = document.getElementById('unsaved-submission-recovery');
  const actions = banner?.querySelector<HTMLFieldSetElement>('[data-recovery-actions]');
  const container = form.closest('.question-container')!;
  let replacementTimer: number | undefined;
  let replacementReady = false;
  let capturing = false;
  let lastAnswer: string | undefined;
  let attemptedCapture = false;
  let pendingSubmission: Event | undefined;
  let navigation: BeforeUnloadEvent | undefined;

  const updateReplacementTimer = (dirty: boolean) => {
    if (!dirty || banner?.dataset.keepDraft) {
      window.clearTimeout(replacementTimer);
      replacementTimer = undefined;
      replacementReady = false;
    } else if (replacementTimer === undefined) {
      replacementTimer = window.setTimeout(() => {
        replacementReady = true;
        void capture();
      }, 120_000);
    }
  };

  const handleEdit = () => {
    pendingSubmission = undefined;
    if (banner?.isConnected) {
      // Let custom elements serialize their edits before checking the form.
      queueMicrotask(() => updateReplacementTimer(isQuestionFormDirty(form)));
    }
  };

  const capture = async () => {
    // Save can clear the draft while this page is still waiting for the response.
    if (capturing || (pendingSubmission && !pendingSubmission.defaultPrevented)) return;
    const fields = getQuestionFormData(form);
    const dirty = isQuestionFormDirty(form, fields);
    if (banner?.isConnected && actions) {
      updateReplacementTimer(dirty);
      if (!replacementReady || actions.disabled) return;
    } else if (!attemptedCapture && !dirty) {
      return;
    }
    const formData = Object.fromEntries(
      Array.from(new Set(fields.keys()), (key) => {
        const values = fields.getAll(key).map(String);
        return [key, values.length === 1 ? values[0] : values];
      }),
    );
    const answer = JSON.stringify(formData);
    if (answer === lastAnswer) return;

    capturing = true;
    attemptedCapture = true;
    if (actions) actions.disabled = true;
    try {
      const { saved } = await client.unsavedSubmissions.upsert.mutate({
        uuid: config.uuid,
        formData,
      });
      if (saved) banner?.remove();
      lastAnswer = answer;
    } catch (err) {
      if (err instanceof TRPCClientError) {
        const status =
          err.meta?.response instanceof Response ? err.meta.response.status : err.data?.httpStatus;
        if (status === 401 || status === 403 || status === 404) {
          window.clearInterval(intervalId);
        } else if (status === 400 || status === 413) {
          lastAnswer = answer;
        }
      }
      // A network or server failure can be retried at the next interval.
    } finally {
      if (actions?.isConnected && !banner?.dataset.keepDraft) actions.disabled = false;
      capturing = false;
    }
  };
  const intervalId = window.setInterval(() => void capture(), 30_000);

  const handleSubmit = (event: SubmitEvent) => {
    if (event.isTrusted) pendingSubmission = event;
  };
  // Legacy Calculation questions submit through jQuery, bypassing native submit events.
  const handleClick = (event: MouseEvent) => {
    if (!event.isTrusted || !form.querySelector('input.postData')) return;
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('button.question-save, button.question-grade')) {
      pendingSubmission = event;
    }
  };
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    navigation = event;
  };
  const handlePageHide = () => {
    // A prompted navigation that reached pagehide was accepted. A crash, failed
    // submission, or timer-driven navigation should leave the draft available.
    if (!attemptedCapture || !navigation?.defaultPrevented) return;
    navigator.sendBeacon(
      config.discardUrl,
      new URLSearchParams({ __csrf_token: config.csrfToken, uuid: config.uuid }),
    );
  };
  const handlePageShow = () => {
    pendingSubmission = undefined;
    navigation = undefined;
    lastAnswer = undefined;
    attemptedCapture = false;
  };

  form.addEventListener('submit', handleSubmit, true);
  form.addEventListener('click', handleClick, true);
  container.addEventListener('input', handleEdit);
  container.addEventListener('change', handleEdit);
  window.addEventListener('beforeunload', handleBeforeUnload);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('pageshow', handlePageShow);

  return () => {
    window.clearInterval(intervalId);
    window.clearTimeout(replacementTimer);
    form.removeEventListener('submit', handleSubmit, true);
    form.removeEventListener('click', handleClick, true);
    container.removeEventListener('input', handleEdit);
    container.removeEventListener('change', handleEdit);
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('pageshow', handlePageShow);
  };
}
