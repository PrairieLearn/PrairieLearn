import { TRPCClientError } from '@trpc/client';

import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

import { Modal } from '../../../src/components/Modal.js';
import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import {
  EXAM_GRACE_ADMISSION_DURATION_MS,
  EXAM_GRACE_CLIENT_DURATION_MS,
  type ExamGraceClientConfig,
  type ExamGraceClientContext,
  getExamGraceOverviewUrl,
  rememberExamGraceToken,
  waitForExamGraceSave,
} from '../../../src/lib/client/exam-grace.js';
import { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';

import { examGraceRequestOptions } from './examGraceStatusRequests.js';
import { getQuestionFormData, isQuestionFormDirty } from './questionForm.js';
import { createServerClock } from './serverClock.js';

export function initializeExamGrace(
  config: ExamGraceClientConfig,
  { onResume }: { onResume: (remainingMS: number) => void },
) {
  const client = createAssessmentInstanceTrpcClient({
    ...config.context,
    csrfToken: config.csrfToken,
  });
  const serverClock = createServerClock(config.serverNow);

  rememberExamGraceToken(config.context);

  const redirect = () => {
    skipNextFormConfirmation();
    window.location.assign(getExamGraceOverviewUrl(config.context));
  };

  const rememberContext = (context: ExamGraceClientContext) => {
    if (context.canSave) {
      Object.assign(config.context, context);
      rememberExamGraceToken(context);
    }
    return context;
  };
  let latestTimerContext: ExamGraceClientContext | null = null;
  const fetchContext = async (lastGrant?: ExamGraceClientContext | null) => {
    const timerContextAtStart = latestTimerContext;
    try {
      // Leave time to use the existing grant if the request stalls at expiry.
      const requestedAt = performance.now();
      const context = await client.examGrace.context.query(undefined, examGraceRequestOptions());
      // An inline grant received since this request began supersedes this fallback refresh.
      if (latestTimerContext !== timerContextAtStart) return latestTimerContext;
      if (!context) return null;
      if (context.canSave) serverClock.observeSample(context.serverNow, requestedAt);
      return rememberContext(context);
    } catch (error) {
      if (latestTimerContext !== timerContextAtStart) return latestTimerContext;
      if (!lastGrant?.canSave || (error instanceof TRPCClientError && error.data)) return null;
      // A lost refresh response may hide either an extension or a subsequent closure.
      // Confirm the earlier grant is still active before reopening the editor.
      const requestedAt = performance.now();
      const status = await client.examGrace.status
        .query({ token: lastGrant.token }, examGraceRequestOptions())
        .catch(() => null);
      if (status?.phase !== 'active' || status.deadline !== lastGrant.deadline) return null;
      serverClock.observeSample(status.serverNow, requestedAt);
      return lastGrant;
    }
  };
  let pendingRefresh: ReturnType<typeof fetchContext> | undefined;
  const refreshContext = (fromTimer?: ExamGraceClientContext | null) => {
    if (fromTimer != null) {
      latestTimerContext = rememberContext(fromTimer);
      return Promise.resolve(latestTimerContext);
    }
    pendingRefresh ??= fetchContext().finally(() => {
      pendingRefresh = undefined;
    });
    return pendingRefresh;
  };

  const expire = async ({
    workspaceVariantId,
    hasWorkspaceFiles,
  }: { workspaceVariantId?: string; hasWorkspaceFiles?: boolean } = {}) => {
    const form = document.querySelector<HTMLFormElement>('form.question-form');
    // Capture before making the question inert; element handlers contribute to this snapshot.
    form?.dispatchEvent(new Event('pl-question-prepare-submission'));
    const snapshot = form ? getQuestionFormData(form) : undefined;
    const dirty = !!form && !!snapshot && isQuestionFormDirty(form, snapshot);
    const question = form?.closest<HTMLElement>('.question-container');
    if (question) question.inert = true;
    // A refresh started before expiry may still deliver a save grant for an extended deadline.
    const context = await fetchContext(await pendingRefresh);
    const remainingMS = serverClock.remainingEditingMS(
      context?.deadline ?? config.context.deadline,
    );
    if (context?.canSave && remainingMS > 0) {
      if (question) question.inert = false;
      onResume(remainingMS);
      return;
    }
    // A read-only response may identify a different deadline from the grant held by this tab.
    let saveDeadline = context?.deadline ?? config.context.deadline;
    const hasSaveGrant = () => config.context.canSave && config.context.deadline === saveDeadline;
    let clientEnd = serverClock.toClientTime(saveDeadline) + EXAM_GRACE_CLIENT_DURATION_MS;
    const workspaceOnly = !!hasWorkspaceFiles && !dirty;
    if (!dirty && !workspaceOnly) {
      redirect();
      return;
    }
    const formData: Record<string, string | string[]> = {};
    if (snapshot) {
      for (const key of new Set(snapshot.keys())) {
        const values = snapshot.getAll(key).map((value) => value.toString());
        formData[key] = values.length === 1 ? values[0] : values;
      }
    }
    const variantId =
      workspaceVariantId ??
      question?.dataset.variantId ??
      (typeof formData.__variant_id === 'string' ? formData.__variant_id : undefined);
    const modalElement = parseHTMLElement<HTMLDivElement>(
      document,
      Modal({
        id: 'examGraceModal',
        title: 'Time limit expired',
        size: 'default',
        form: false,
        body: html`
          <p>
            ${
              workspaceOnly
                ? 'Do you want to submit the latest files saved in your workspace for grading?'
                : hasWorkspaceFiles
                  ? 'Save the answers you had on this tab when time ran out and the latest files saved in your workspace, or discard your changes.'
                  : 'You have unsaved answers. Save your work as it was when your time expired, or discard it.'
            }
          </p>
          ${
            hasWorkspaceFiles
              ? html`<p>Unsaved changes in the workspace editor are not included.</p>`
              : ''
          }
          <div class="alert alert-danger" role="alert" data-grace-error hidden></div>
          <p class="mb-0">
            Time to choose:
            <span role="timer" aria-label="Saving time remaining" data-grace-countdown
              >Checking…</span
            >
          </p>
        `,
        footer: html`
          <button type="button" class="btn btn-outline-secondary" data-grace-discard>
            Discard answers
          </button>
          <button type="button" class="btn btn-primary" data-grace-check hidden>Check again</button>
          <button type="button" class="btn btn-primary" data-grace-save disabled>
            Save answers
          </button>
        `,
      }),
    );
    document.body.append(modalElement);
    const saveButton = modalElement.querySelector<HTMLButtonElement>('[data-grace-save]')!;
    const discardButton = modalElement.querySelector<HTMLButtonElement>('[data-grace-discard]')!;
    const checkButton = modalElement.querySelector<HTMLButtonElement>('[data-grace-check]')!;
    const countdown = modalElement.querySelector<HTMLElement>('[data-grace-countdown]')!;
    const errorMessage = modalElement.querySelector<HTMLElement>('[data-grace-error]')!;
    const modal = window.bootstrap.Modal.getOrCreateInstance(modalElement, {
      backdrop: 'static',
      keyboard: false,
    });
    modal.show();
    let saving = false;
    let failed = false;
    let saveId = crypto.randomUUID();
    let admitted = false;
    let admissionEnd: number | undefined;
    let checkingExpiry = false;
    let finished = false;
    const initialStatus = new AbortController();
    let timer: number;
    const updateSavingTime = (
      status: Awaited<ReturnType<typeof client.examGrace.status.query>>,
      requestedAt: number,
    ) => {
      serverClock.observeSample(status.serverNow, requestedAt);
      if (saveDeadline !== status.deadline) {
        if (admitted) {
          // The submitted answer may already be saved. A new save ID could submit it twice.
          finished = true;
          countdown.parentElement!.hidden = true;
          saveButton.hidden = true;
          checkButton.hidden = true;
          discardButton.disabled = false;
          discardButton.textContent = 'Continue';
          errorMessage.textContent =
            "The deadline changed and we couldn't confirm your earlier save. Please contact your instructor or proctor.";
          errorMessage.hidden = false;
          return false;
        }
        saveDeadline = status.deadline;
        saveId = crypto.randomUUID();
        admissionEnd = undefined;
        saving = false;
        discardButton.disabled = false;
      }
      const confirmedEnd = serverClock.toClientTime(status.clientEnd);
      clientEnd = status.phase === 'grace' ? confirmedEnd : Math.min(clientEnd, confirmedEnd);
      const canSave =
        (admissionEnd ?? clientEnd) > performance.now() &&
        (admissionEnd !== undefined || (status.phase === 'grace' && hasSaveGrant()));
      saveButton.disabled = saving || !variantId || !canSave;
      return canSave;
    };
    const finishSavingPeriod = async () => {
      initialStatus.abort();
      checkingExpiry = true;
      checkButton.disabled = true;
      saveButton.disabled = true;
      try {
        // The proctor may have extended the exam while the student was reading the prompt.
        const current = await refreshContext();
        const requestedAt = performance.now();
        const status = await client.examGrace.status.query(
          { token: current?.token ?? config.context.token },
          examGraceRequestOptions(),
        );
        if (finished) return;
        if (status.phase === 'grace' && updateSavingTime(status, requestedAt)) {
          checkingExpiry = false;
          checkButton.hidden = true;
          saveButton.hidden = false;
          errorMessage.hidden = true;
          tick();
          return;
        }
        if (status.phase === 'active') {
          serverClock.observeSample(status.serverNow, requestedAt);
          const remainingMS = serverClock.remainingEditingMS(status.deadline);
          if (current?.canSave && remainingMS > 0) {
            finished = true;
            if (question) question.inert = false;
            modalElement.addEventListener(
              'hidden.bs.modal',
              () => {
                modal.dispose();
                modalElement.remove();
              },
              { once: true },
            );
            modalElement.addEventListener('shown.bs.modal', () => modal.hide(), { once: true });
            modal.hide();
            onResume(remainingMS);
            return;
          }
        } else if (status.phase !== 'grace') {
          if (!failed) {
            redirect();
          } else {
            checkButton.hidden = true;
            saveButton.hidden = false;
            errorMessage.hidden = false;
            errorMessage.textContent = workspaceOnly
              ? "The saving period has ended. We couldn't confirm that your workspace files were submitted. Please contact your instructor or proctor."
              : "The saving period has ended. We couldn't confirm that your answers were saved. Your answers are still on this tab. Please contact your instructor or proctor.";
          }
          return;
        }
      } catch {
        // Keep the frozen answer when current access could not be confirmed.
      }
      if (finished) return;
      saveButton.hidden = true;
      checkButton.hidden = false;
      checkButton.disabled = false;
      errorMessage.hidden = false;
      errorMessage.textContent = workspaceOnly
        ? "We couldn't confirm the saving period. Check again or contact your instructor or proctor."
        : "We couldn't confirm the saving period. Your answers are still on this tab. Check again or contact your instructor or proctor.";
    };
    checkButton.addEventListener('click', () => void finishSavingPeriod());
    saveButton.disabled = !variantId || !hasSaveGrant();
    const tick = () => {
      window.clearTimeout(timer);
      if (checkingExpiry || finished) return;
      const remaining = Math.max(0, (admissionEnd ?? clientEnd) - performance.now());
      countdown.textContent = `${Math.ceil(remaining / 1000)} seconds`;
      if ((remaining === 0 || !hasSaveGrant()) && !saving) {
        void finishSavingPeriod();
      } else {
        timer = window.setTimeout(tick, 250);
      }
    };
    discardButton.addEventListener('click', () => {
      finished = true;
      window.clearTimeout(timer);
      redirect();
    });
    saveButton.addEventListener('click', async () => {
      if (
        checkingExpiry ||
        finished ||
        saving ||
        performance.now() >= (admissionEnd ?? clientEnd) ||
        !variantId ||
        !hasSaveGrant()
      ) {
        return;
      }
      saving = true;
      saveButton.disabled = true;
      discardButton.disabled = true;
      saveButton.textContent = 'Saving answers…';
      errorMessage.hidden = true;
      const id = saveId;
      const isCurrent = () => !finished && id === saveId;
      const token = config.context.token;
      const requestedAt = performance.now();
      try {
        if (!admitted) {
          const admission = await client.examGrace.beginSave.mutate(
            { token, variantId, saveId: id },
            examGraceRequestOptions(),
          );
          if (!isCurrent()) return;
          admitted = true;
          admissionEnd = serverClock.toClientTime(admission.expiresAt);
        }
        const save = client.examGrace.save.mutate({
          token,
          saveId: id,
          formData: workspaceOnly ? null : formData,
        });
        await waitForExamGraceSave(
          save.then(() => {
            if (!isCurrent()) return;
            finished = true;
            window.clearTimeout(timer);
            redirect();
          }),
          admissionEnd!,
        );
      } catch (error) {
        if (!isCurrent()) return;
        if (!admitted) {
          // A lost response may hide a successful admission. Retry its ID until it expires.
          admissionEnd =
            error instanceof TRPCClientError && error.data
              ? undefined
              : (admissionEnd ?? requestedAt + EXAM_GRACE_ADMISSION_DURATION_MS);
        }
        saving = false;
        failed = true;
        saveButton.disabled = false;
        discardButton.disabled = false;
        if (admitted) discardButton.textContent = 'Continue';
        saveButton.textContent = 'Try again';
        errorMessage.textContent = workspaceOnly
          ? "We couldn't confirm that your workspace files were submitted. Please try again."
          : "We couldn't confirm that your answers were saved. Your answers are still on this tab. Please try again.";
        errorMessage.hidden = false;
        tick();
      }
    });
    tick();
    if (initialStatus.signal.aborted) return;
    const requestedAt = performance.now();
    void client.examGrace.status
      .query({ token: config.context.token }, examGraceRequestOptions(initialStatus.signal))
      .then((status) => {
        if (initialStatus.signal.aborted || finished) return;
        if (status.phase === 'active' && status.deadline !== saveDeadline) {
          void finishSavingPeriod();
          return;
        }
        updateSavingTime(status, requestedAt);
        tick();
      })
      .catch(() => {
        // The local countdown and Save remain available when status cannot be refreshed.
      });
  };

  return { expire, refreshContext, serverClock };
}
