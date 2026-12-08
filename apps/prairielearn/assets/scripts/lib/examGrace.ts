import { TRPCClientError } from '@trpc/client';

import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';
import { getAppError } from '@prairielearn/trpc/client';

import { ExamGracePendingTabs, ExamGraceStatus } from '../../../src/components/ExamGraceStatus.js';
import { Modal } from '../../../src/components/Modal.js';
import {
  EXAM_GRACE_CLIENT_DURATION_MS,
  type ExamGraceClientConfig,
  type ExamGraceClientContext,
  rememberExamGraceToken,
} from '../../../src/lib/client/exam-grace.js';
import { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';
import type { ExamGraceError } from '../../../src/trpc/assessmentInstance/exam-grace.js';

import { ExamGraceSaveAttempt } from './examGraceSaveAttempt.js';
import { initializeExamGraceStatus, renderExamGracePendingTabs } from './examGraceStatus.js';
import { examGraceRequestOptions, isExamGraceForbidden } from './examGraceStatusRequests.js';
import { initializeExamGraceTabs } from './examGraceTabs.js';
import {
  getQuestionFormData,
  isQuestionFormDirty,
  resetQuestionFormState,
} from './questionForm.js';
import { createServerClock } from './serverClock.js';

export function initializeExamGrace(
  config: ExamGraceClientConfig,
  { onResume }: { onResume: (remainingMS: number) => void },
) {
  const client = createAssessmentInstanceTrpcClient({
    ...config.context,
    csrfToken: config.csrfToken,
  });
  let expired = false;
  let updateOtherTabs = () => {};
  const tabs = initializeExamGraceTabs(config.context.assessmentInstanceId, () =>
    updateOtherTabs(),
  );
  const questionLabel = config.questionLabel ?? 'This question';
  const serverClock = createServerClock(config.serverNow);

  rememberExamGraceToken(config.context);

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

  const expire = async (options: { variantId?: string; hasWorkspaceFiles?: boolean } = {}) => {
    if (expired) return;
    expired = true;
    const form = document.querySelector<HTMLFormElement>('form.question-form');
    // Capture before making the question inert; element handlers contribute to this snapshot.
    form?.dispatchEvent(new Event('pl-question-prepare-submission'));
    const snapshot = form ? getQuestionFormData(form) : undefined;
    const dirty = !!form && !!snapshot && isQuestionFormDirty(form, snapshot);
    const workspaceOnly = !!options.hasWorkspaceFiles && !dirty;
    const question = form?.closest<HTMLElement>('.question-container');
    if (question) question.inert = true;
    // A refresh started before expiry may still deliver a save grant for an extended deadline.
    const context = await fetchContext(await pendingRefresh);
    const remainingMS = serverClock.remainingEditingMS(
      context?.deadline ?? config.context.deadline,
    );
    if (context?.canSave && remainingMS > 0) {
      if (question) question.inert = false;
      expired = false;
      onResume(remainingMS);
      return;
    }
    // A read-only response may identify a different deadline from the grant held by this tab.
    let saveDeadline = context?.deadline ?? config.context.deadline;
    const hasSaveGrant = () => config.context.canSave && config.context.deadline === saveDeadline;
    const formData: Record<string, string | string[]> = {};
    if (snapshot) {
      for (const key of new Set(snapshot.keys())) {
        const values = snapshot.getAll(key).map((value) => value.toString());
        formData[key] = values.length === 1 ? values[0] : values;
      }
    }
    const variantId =
      options.variantId ??
      question?.dataset.variantId ??
      (typeof formData.__variant_id === 'string' ? formData.__variant_id : undefined);
    let clientEnd = serverClock.toClientTime(saveDeadline) + EXAM_GRACE_CLIENT_DURATION_MS;
    const modalElement = parseHTMLElement<HTMLDivElement>(
      document,
      Modal({
        id: 'examGraceModal',
        title: 'Time limit expired',
        size: 'default',
        form: false,
        body: html`
          <p class="fw-semibold">${questionLabel}</p>
          <p>
            ${
              workspaceOnly
                ? 'Do you want to submit the captured workspace files?'
                : 'You have unsaved answers on this tab. Save your work as it was when your time expired, or discard it.'
            }
          </p>
          ${
            options.hasWorkspaceFiles
              ? html`<p>
                  PrairieLearn captures files saved in the workspace shortly before time runs out.
                  Unsaved changes in the editor are not included.
                </p>`
              : ''
          }
          ${ExamGracePendingTabs()}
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
    let saving = false;
    let recovery: Promise<'active' | 'grace' | 'ended' | 'unknown'> | undefined;
    let settled = false;
    let captureError: string | undefined;
    let failed = false;
    let attempt = new ExamGraceSaveAttempt(saveDeadline);
    const initialStatus = new AbortController();
    let timer: number;
    const updateSavingTime = (
      status: Exclude<
        Awaited<ReturnType<typeof client.examGrace.status.query>>,
        { phase: 'untimed' }
      >,
      requestedAt: number,
    ) => {
      serverClock.observeSample(status.serverNow, requestedAt);
      saveDeadline = status.deadline;
      if (attempt.deadline !== saveDeadline) {
        attempt = new ExamGraceSaveAttempt(saveDeadline, attempt);
        saving = false;
        if (captureError && hasSaveGrant()) {
          captureError = undefined;
          tabs.setPendingQuestion(questionLabel);
        }
        discardButton.disabled = false;
        discardButton.textContent = attempt.hasUnconfirmedPreviousSave
          ? 'Continue'
          : 'Discard answers';
        saveButton.textContent = 'Try again';
      }
      const confirmedEnd = serverClock.toClientTime(status.clientEnd);
      clientEnd = status.phase === 'grace' ? confirmedEnd : Math.min(clientEnd, confirmedEnd);
      const canSave =
        (attempt.admissionEnd ?? clientEnd) > performance.now() &&
        (attempt.admissionEnd !== undefined || (status.phase === 'grace' && hasSaveGrant()));
      saveButton.disabled = saving || !!captureError || !variantId || !canSave;
      return canSave;
    };
    let savedMessage = workspaceOnly
      ? `Workspace files for ${questionLabel} were saved.`
      : `Your answers for ${questionLabel} were saved.`;
    let unconfirmedNotice: HTMLElement | undefined;
    const resume = (remainingMS: number) => {
      unconfirmedNotice = undefined;
      settled = true;
      expired = false;
      window.clearTimeout(timer);
      tabs.setPendingQuestion(null);
      updateOtherTabs = () => {};
      if (question) question.inert = false;
      modalElement.addEventListener(
        'hidden.bs.modal',
        () => {
          modal.dispose();
          modalElement.remove();
        },
        { once: true },
      );
      // Recovery can finish while the modal's opening transition is still running.
      modalElement.addEventListener('shown.bs.modal', () => modal.hide(), { once: true });
      modal.hide();
      onResume(remainingMS);
    };
    const showStatus = (
      outcome: 'saved' | 'unconfirmed' | 'captureFailed' | 'discarded' | 'clean' | 'expired',
    ) => {
      const workspaceTab = options.variantId !== undefined;
      const resumeWorkspace =
        workspaceTab && (outcome === 'clean' || outcome === 'saved' || outcome === 'captureFailed');
      settled = true;
      window.clearTimeout(timer);
      tabs.setPendingQuestion(null);
      if (form && outcome !== 'unconfirmed') {
        resetQuestionFormState(form, outcome === 'saved' ? snapshot : undefined);
      }
      const content = parseHTMLElement<HTMLDivElement>(document, ExamGraceStatus());
      const outcomeMessage =
        outcome === 'saved'
          ? savedMessage
          : outcome === 'captureFailed'
            ? captureError
            : outcome === 'unconfirmed'
              ? `We couldn't confirm the save for ${questionLabel}. Contact your instructor or proctor if you need to verify it.`
              : undefined;
      if (outcomeMessage) {
        const notice = parseHTMLElement<HTMLParagraphElement>(
          document,
          html`<p aria-live="polite">${outcomeMessage}</p>`,
        );
        content.prepend(notice);
        // A response can still arrive after Continue, even during finalization.
        if (outcome === 'unconfirmed') unconfirmedNotice = notice;
      }
      modalElement.querySelector('.modal-body')!.replaceChildren(content);
      modalElement.querySelector('.modal-footer')!.remove();
      const status = initializeExamGraceStatus(
        { ...config.context, csrfToken: config.csrfToken },
        {
          container: content,
          heading: modalElement.querySelector<HTMLElement>('.modal-title')!,
          tabs,
          onActive:
            resumeWorkspace || outcome === 'unconfirmed'
              ? (context, remainingMS) => {
                  Object.assign(config.context, context);
                  resume(remainingMS);
                }
              : undefined,
          graceHeading:
            outcome === 'saved'
              ? 'Answers saved'
              : outcome === 'captureFailed'
                ? 'Workspace files not submitted'
                : outcome === 'discarded'
                  ? 'Answers discarded'
                  : 'Time limit expired',
          graceMessage:
            outcome === 'discarded'
              ? `Unsaved work for ${questionLabel} was discarded.`
              : outcomeMessage
                ? 'Your exam time has ended.'
                : outcome === 'clean' && workspaceTab
                  ? 'This workspace has no files configured for grading.'
                  : outcome === 'clean'
                    ? 'There are no unsaved answers on this tab.'
                    : 'The saving period has ended. Unsaved work on this tab was not submitted.',
        },
      );
      updateOtherTabs = status.updatePendingQuestions;
    };
    const checkAccess = () => {
      initialStatus.abort();
      recovery ??= (async () => {
        try {
          // A deadline extension invalidates the old token and restores ordinary access.
          const current = await fetchContext();
          const requestedAt = performance.now();
          const status = await client.examGrace.status.query(
            { token: current?.token ?? config.context.token },
            examGraceRequestOptions(),
          );
          if (!settled && status.phase === 'grace') {
            return updateSavingTime(status, requestedAt)
              ? ('grace' as const)
              : ('unknown' as const);
          }
          if (status.phase !== 'active') return 'ended' as const;
          serverClock.observeSample(status.serverNow, requestedAt);
          const remainingMS = serverClock.remainingEditingMS(status.deadline);
          if (!current?.canSave || remainingMS <= 0) return 'unknown' as const;
          if (!settled) resume(remainingMS);
          return 'active' as const;
        } catch {
          return 'unknown' as const;
        }
      })().finally(() => {
        recovery = undefined;
      });
      return recovery;
    };
    const resumeIfForbidden = async (error: unknown) =>
      !settled && isExamGraceForbidden(error) && (await checkAccess()) === 'active';
    const finishSavingPeriod = async () => {
      checkButton.disabled = true;
      saveButton.disabled = true;
      // Keep the draft until the server confirms the exam is still over.
      const access = await checkAccess();
      if (settled || captureError) return;
      checkButton.hidden = access !== 'unknown';
      saveButton.hidden = access === 'unknown';
      if (access === 'grace') {
        errorMessage.hidden = true;
        tick();
        return;
      }
      if (access === 'ended') tabs.setPendingQuestion(null);
      checkButton.disabled = false;
      if (access === 'ended' && !failed) {
        showStatus('expired');
        return;
      }
      errorMessage.hidden = false;
      errorMessage.textContent =
        access === 'unknown'
          ? "We couldn't confirm the saving period. Your answers are still on this tab. Check again or contact your instructor or proctor."
          : workspaceOnly
            ? "The saving period has ended. We couldn't confirm that your workspace files were submitted. Please contact your instructor or proctor."
            : "The saving period has ended. We couldn't confirm that your answers were saved. Your answers are still on this tab. Please contact your instructor or proctor.";
    };
    checkButton.addEventListener('click', () => void finishSavingPeriod());
    saveButton.disabled = !variantId || !hasSaveGrant();
    const tick = () => {
      window.clearTimeout(timer);
      if (settled) return;
      const remaining = Math.max(0, (attempt.admissionEnd ?? clientEnd) - performance.now());
      countdown.textContent = `${Math.ceil(remaining / 1000)} seconds`;
      if ((remaining === 0 || !hasSaveGrant()) && !saving && !recovery) {
        void finishSavingPeriod();
      } else {
        timer = window.setTimeout(tick, 250);
      }
    };
    discardButton.addEventListener('click', () => {
      showStatus(
        captureError
          ? 'captureFailed'
          : attempt.admitted || attempt.hasUnconfirmedPreviousSave
            ? 'unconfirmed'
            : 'discarded',
      );
    });
    saveButton.addEventListener('click', async () => {
      const requestedAt = performance.now();
      if (
        saving ||
        recovery ||
        settled ||
        captureError ||
        requestedAt >= (attempt.admissionEnd ?? clientEnd) ||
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
      const current = attempt;
      const isCurrent = () => attempt === current && (!settled || !!unconfirmedNotice);
      try {
        await current.save({
          client,
          serverClock,
          token: config.context.token,
          variantId,
          isCurrent,
          submit: (input) =>
            workspaceOnly
              ? client.examGrace.saveWorkspace.mutate(input)
              : client.examGrace.save.mutate({ ...input, formData }),
          onSaved: (which) => {
            if (which === 'previous' && options.hasWorkspaceFiles) {
              savedMessage = `Your earlier submission for ${questionLabel} was confirmed. It uses the workspace files from the earlier time limit.`;
            }
            if (unconfirmedNotice) {
              unconfirmedNotice.textContent = savedMessage;
              unconfirmedNotice = undefined;
              if (form) resetQuestionFormState(form, snapshot);
            } else if (!settled) {
              showStatus('saved');
            }
          },
        });
      } catch (err) {
        if (current !== attempt) return;
        await resumeIfForbidden(err);
        // Recovery may have resumed editing or opened a saving period for a new deadline.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- Recovery can settle the prompt.
        if (settled || current !== attempt) return;
        saving = false;
        failed = true;
        const appError = getAppError<ExamGraceError['Save' | 'SaveWorkspace']>(err);
        if (appError?.code === 'WORKSPACE_CAPTURE_FAILED') {
          captureError = appError.message;
          tabs.setPendingQuestion(null);
          saveButton.textContent = 'Saving unavailable';
          errorMessage.textContent = appError.message;
        } else {
          saveButton.textContent = 'Try again';
          errorMessage.textContent = attempt.hasUnconfirmedPreviousSave
            ? "We couldn't verify your earlier save after the deadline changed. Please try again or contact your instructor or proctor."
            : workspaceOnly
              ? "We couldn't confirm that your workspace files were submitted. Please try again."
              : "We couldn't confirm that your answers were saved. Your answers are still on this tab. Please try again.";
        }
        // A failed admission never sent the answer. An unconfirmed completion may have saved it.
        if (attempt.admitted || attempt.hasUnconfirmedPreviousSave) {
          discardButton.textContent = 'Continue';
        }
        saveButton.disabled = !!captureError;
        discardButton.disabled = false;
        errorMessage.hidden = false;
        tick();
      }
    });
    updateOtherTabs = () => renderExamGracePendingTabs(modalElement, tabs.getPendingQuestions());
    updateOtherTabs();
    if (!dirty && !workspaceOnly) {
      showStatus('clean');
      modal.show();
      return;
    }
    tabs.setPendingQuestion(questionLabel);
    modal.show();
    tick();
    if (initialStatus.signal.aborted) return;
    const requestedAt = performance.now();
    void client.examGrace.status
      .query({ token: config.context.token }, examGraceRequestOptions(initialStatus.signal))
      .then((status) => {
        if (initialStatus.signal.aborted || settled || status.phase === 'untimed') return;
        updateSavingTime(status, requestedAt);
        tick();
      })
      .catch(async (error) => {
        await resumeIfForbidden(error);
        // The local countdown and Save remain available when status cannot be refreshed.
      });
  };

  return { expire, refreshContext, serverClock };
}
