import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

import { Modal } from '../../../src/components/Modal.js';
import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import {
  SUBMISSION_GRACE_PERIOD_CLIENT_DURATION_MS,
  SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS,
  type SubmissionGracePeriodClientConfig,
  fetchSubmissionGracePeriodStatus,
  postSubmissionGracePeriodAction,
  waitForSubmissionGracePeriodSave,
} from '../../../src/lib/client/submission-grace-period.js';

import { getQuestionFormData, isQuestionFormDirty } from './questionForm.js';
import { createServerClock } from './serverClock.js';

export function initializeSubmissionGrace(
  config: SubmissionGracePeriodClientConfig,
  { onResume }: { onResume: (remainingMS: number | null) => void },
) {
  const serverClock = createServerClock(config.serverNow);

  const redirect = () => {
    skipNextFormConfirmation();
    window.location.assign(config.overviewUrl);
  };

  const readStatus = async () => {
    const startedAt = performance.now();
    const status = await fetchSubmissionGracePeriodStatus(config.overviewUrl);
    if (status.phase !== 'untimed') serverClock.observeSample(status.serverNow, startedAt);
    return status;
  };
  const restoredEditingTime = (status: Awaited<ReturnType<typeof readStatus>> | undefined) => {
    if (status?.phase === 'untimed') return null;
    if (status?.phase !== 'active') return undefined;
    const remaining = serverClock.remainingEditingMS(status.deadline);
    if (remaining <= 0) return undefined;
    config.deadline = status.deadline;
    return remaining;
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
    const initialStatus = await readStatus().catch(() => undefined);
    const editingTime = restoredEditingTime(initialStatus);
    if (editingTime !== undefined) {
      if (question) question.inert = false;
      onResume(editingTime);
      return;
    }
    let saveDeadline =
      initialStatus && initialStatus.phase !== 'untimed' ? initialStatus.deadline : config.deadline;
    let clientEnd =
      serverClock.toClientTime(saveDeadline) + SUBMISSION_GRACE_PERIOD_CLIENT_DURATION_MS;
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
        id: 'submissionGraceModal',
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
    let saveId: string | undefined;
    // Only a save already attempted during the decision window can retry until the server cutoff.
    const saveEnd = () =>
      saveId
        ? serverClock.toClientTime(saveDeadline) + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS
        : clientEnd;
    let checkingExpiry = false;
    let finished = false;
    let timer: number;
    const stopSaving = (message: string) => {
      finished = true;
      countdown.parentElement!.hidden = true;
      saveButton.hidden = true;
      checkButton.hidden = true;
      discardButton.disabled = false;
      discardButton.textContent = 'Continue';
      errorMessage.textContent = message;
      errorMessage.hidden = false;
    };
    const updateSavingTime = (
      status: Exclude<Awaited<ReturnType<typeof readStatus>>, { phase: 'untimed' }>,
    ) => {
      if (!status.canSave) {
        stopSaving(
          'This exam is no longer accepting answers. Please contact your instructor or proctor.',
        );
        return false;
      }
      if (saveDeadline !== status.deadline) {
        if (saveId) {
          // The submitted answer may already be saved. A new save ID could submit it twice.
          stopSaving(
            "The deadline changed and we couldn't confirm your earlier save. Please contact your instructor or proctor.",
          );
          return false;
        }
        saveDeadline = status.deadline;
      }
      const confirmedEnd = serverClock.toClientTime(status.clientEnd);
      clientEnd =
        status.phase === 'grace_period' ? confirmedEnd : Math.min(clientEnd, confirmedEnd);
      const canSave =
        saveEnd() > performance.now() && (status.phase === 'grace_period' || !!saveId);
      saveButton.disabled = saving || !variantId || !canSave;
      return canSave;
    };
    const resumeEditing = (remainingMS: number | null) => {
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
    };
    const finishSavingPeriod = async () => {
      checkingExpiry = true;
      checkButton.disabled = true;
      saveButton.disabled = true;
      try {
        // The proctor may have extended the exam while the student was reading the prompt.
        const status = await readStatus();
        if (finished) return;
        const editingTime = restoredEditingTime(status);
        if (editingTime !== undefined) {
          resumeEditing(editingTime);
          return;
        }
        if (status.phase === 'grace_period' && updateSavingTime(status)) {
          checkingExpiry = false;
          checkButton.hidden = true;
          saveButton.hidden = false;
          errorMessage.hidden = true;
          tick();
          return;
        }
        if (
          status.phase !== 'grace_period' &&
          status.phase !== 'active' &&
          status.phase !== 'untimed'
        ) {
          if (!saveId) {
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
    saveButton.disabled = !variantId;
    const tick = () => {
      window.clearTimeout(timer);
      if (checkingExpiry || finished) return;
      const remaining = Math.max(0, saveEnd() - performance.now());
      countdown.textContent = `${Math.ceil(remaining / 1000)} seconds`;
      if (remaining === 0 && !saving) {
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
    const canStartSave = () =>
      !checkingExpiry && !finished && !saving && performance.now() < saveEnd();
    saveButton.addEventListener('click', async () => {
      if (!variantId || !canStartSave()) return;
      saving = true;
      saveButton.disabled = true;
      discardButton.disabled = true;
      saveButton.textContent = 'Saving answers…';
      errorMessage.hidden = true;
      saveId ??= crypto.randomUUID();
      try {
        const save = postSubmissionGracePeriodAction(config.overviewUrl, {
          __action: 'save',
          __csrf_token: config.csrfToken,
          deadline: saveDeadline,
          variantId,
          saveId,
          formData: JSON.stringify(workspaceOnly ? null : formData),
        });
        await waitForSubmissionGracePeriodSave(
          save.then(() => {
            if (finished) return;
            finished = true;
            window.clearTimeout(timer);
            redirect();
          }),
          saveEnd(),
        );
      } catch {
        if (finished) return;
        saving = false;
        saveButton.disabled = false;
        discardButton.disabled = false;
        discardButton.textContent = 'Continue';
        saveButton.textContent = 'Try again';
        errorMessage.textContent = workspaceOnly
          ? "We couldn't confirm that your workspace files were submitted. Please try again."
          : "We couldn't confirm that your answers were saved. Your answers are still on this tab. Please try again.";
        errorMessage.hidden = false;
        tick();
      }
    });
    if (initialStatus && initialStatus.phase !== 'untimed') updateSavingTime(initialStatus);
    tick();
  };

  return { expire, serverClock };
}
