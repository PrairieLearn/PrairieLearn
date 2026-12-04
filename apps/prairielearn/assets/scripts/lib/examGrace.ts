import { TRPCClientError } from '@trpc/client';

import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';
import { getAppError } from '@prairielearn/trpc/client';

import { Modal } from '../../../src/components/Modal.js';
import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import {
  EXAM_GRACE_CLIENT_DURATION_MS,
  type ExamGraceClientConfig,
  getExamGraceOverviewUrl,
  getExamGraceStorageKey,
} from '../../../src/lib/client/exam-grace.js';
import { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';
import type { ExamGraceError } from '../../../src/trpc/assessmentInstance/exam-grace.js';

import { getQuestionFormData, isQuestionFormDirty } from './questionForm.js';

export function initializeExamGrace(
  config: ExamGraceClientConfig,
  { onResume }: { onResume: (remainingMS: number) => void },
) {
  const client = createAssessmentInstanceTrpcClient({
    ...config.context,
    csrfToken: config.csrfToken,
  });
  let expired = false;
  const serverClockOrigin = performance.now() - Date.parse(config.serverNow);

  const rememberContext = () => {
    sessionStorage.setItem(
      getExamGraceStorageKey(config.context.assessmentInstanceId),
      config.context.token,
    );
  };
  rememberContext();

  const redirect = () => {
    skipNextFormConfirmation();
    window.location.assign(getExamGraceOverviewUrl(config.context));
  };

  const refreshContext = async () => {
    if (expired) return;
    try {
      const context = await client.examGrace.context.query();
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Expiry can occur while the request is in flight.
      if (expired || !context.canSave) return;
      Object.assign(config.context, context);
      rememberContext();
    } catch {
      // Expiry can revoke ordinary access while an already-issued grant remains usable.
    }
  };

  const expire = (options: { variantId?: string; hasWorkspaceFiles?: boolean } = {}) => {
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
      options.variantId ??
      question?.dataset.variantId ??
      (typeof formData.__variant_id === 'string' ? formData.__variant_id : undefined);
    let clientEnd =
      serverClockOrigin + Date.parse(config.context.deadline) + EXAM_GRACE_CLIENT_DURATION_MS;
    if (clientEnd <= performance.now()) {
      redirect();
      return;
    }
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
                ? 'Do you want to submit the workspace files saved when your exam time expired for grading?'
                : 'You have unsaved answers. Save your work as it was when your time expired, or discard it.'
            }
          </p>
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
          <button type="button" class="btn btn-primary" data-grace-save disabled>
            Save answers
          </button>
        `,
      }),
    );
    document.body.append(modalElement);
    const saveButton = modalElement.querySelector<HTMLButtonElement>('[data-grace-save]')!;
    const discardButton = modalElement.querySelector<HTMLButtonElement>('[data-grace-discard]')!;
    const countdown = modalElement.querySelector<HTMLElement>('[data-grace-countdown]')!;
    const errorMessage = modalElement.querySelector<HTMLElement>('[data-grace-error]')!;
    const modal = window.bootstrap.Modal.getOrCreateInstance(modalElement, {
      backdrop: 'static',
      keyboard: false,
    });
    modal.show();
    let saving = false;
    let recovery: Promise<boolean> | undefined;
    let resumed = false;
    let captureFailed = false;
    let failed = false;
    let admission: { id: string; end: number } | undefined;
    saveButton.disabled = !variantId;
    const tick = () => {
      const remaining = Math.max(0, (admission?.end ?? clientEnd) - performance.now());
      countdown.textContent = `${Math.ceil(remaining / 1000)} seconds`;
      if (remaining === 0 && !saving && !recovery) {
        window.clearInterval(timer);
        if (captureFailed) return;
        if (failed) {
          saveButton.disabled = true;
          errorMessage.textContent = workspaceOnly
            ? "The saving period has ended. We couldn't confirm that your workspace files were submitted. Please contact your instructor or proctor."
            : "The saving period has ended. We couldn't confirm that your answers were saved. Your answers are still on this tab. Please contact your instructor or proctor.";
        } else {
          redirect();
        }
      }
    };
    const timer = window.setInterval(tick, 250);
    const resumeIfActive = async (error: unknown): Promise<boolean> => {
      if (resumed) return true;
      if (!(error instanceof TRPCClientError) || error.data?.code !== 'FORBIDDEN') return false;
      if (!recovery) {
        recovery = (async () => {
          try {
            // Extending the deadline invalidates the old grant but can restore ordinary exam access.
            const context = await client.examGrace.context.query();
            if (!context.canSave) return false;
            const requestedAt = performance.now();
            const status = await client.examGrace.status.query({ token: context.token });
            const remainingMS =
              Date.parse(status.deadline) -
              Date.parse(status.serverNow) -
              (performance.now() - requestedAt);
            if (status.phase !== 'active' || remainingMS <= 0) return false;
            resumed = true;
            window.clearInterval(timer);
            Object.assign(config.context, context);
            rememberContext();
            expired = false;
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
            return true;
          } catch {
            // Keep the captured answer available when current access cannot be confirmed.
            return false;
          }
        })().finally(() => {
          recovery = undefined;
        });
      }
      return await recovery;
    };
    discardButton.addEventListener('click', () => {
      window.clearInterval(timer);
      redirect();
    });
    saveButton.addEventListener('click', async () => {
      if (
        saving ||
        recovery ||
        resumed ||
        captureFailed ||
        performance.now() >= (admission?.end ?? clientEnd) ||
        !variantId
      ) {
        return;
      }
      saving = true;
      saveButton.disabled = true;
      discardButton.disabled = true;
      saveButton.textContent = 'Saving answers…';
      errorMessage.hidden = true;
      try {
        if (!admission) {
          const result = await client.examGrace.beginSave.mutate({
            token: config.context.token,
            variantId,
          });
          admission = {
            id: result.id,
            end: serverClockOrigin + Date.parse(result.expiresAt),
          };
        }
        if (workspaceOnly) {
          await client.examGrace.saveWorkspace.mutate({
            token: config.context.token,
            saveId: admission.id,
          });
        } else {
          await client.examGrace.save.mutate({
            token: config.context.token,
            saveId: admission.id,
            formData,
          });
        }
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- A concurrent status request can restore access while saving.
        if (resumed) return;
        window.clearInterval(timer);
        redirect();
      } catch (err) {
        if (await resumeIfActive(err)) return;
        saving = false;
        failed = true;
        const appError = getAppError<ExamGraceError['Save' | 'SaveWorkspace']>(err);
        if (appError?.code === 'WORKSPACE_CAPTURE_FAILED') {
          captureFailed = true;
          saveButton.textContent = 'Saving unavailable';
          discardButton.textContent = 'Continue';
          errorMessage.textContent = appError.message;
        } else {
          saveButton.textContent = 'Try again';
          errorMessage.textContent = workspaceOnly
            ? "We couldn't confirm that your workspace files were submitted. Please try again."
            : "We couldn't confirm that your answers were saved. Your answers are still on this tab. Please try again.";
        }
        saveButton.disabled = captureFailed;
        discardButton.disabled = false;
        errorMessage.hidden = false;
        tick();
      }
    });
    const requestedAt = performance.now();
    void client.examGrace.status
      .query({ token: config.context.token })
      .then((status) => {
        if (resumed) return;
        clientEnd = Math.min(
          clientEnd,
          performance.now() +
            Math.max(
              0,
              Date.parse(status.clientEnd) -
                Date.parse(status.serverNow) -
                (performance.now() - requestedAt),
            ),
        );
        saveButton.disabled =
          saving || captureFailed || !variantId || (!admission && status.phase !== 'grace');
        tick();
      })
      .catch(async (error) => {
        await resumeIfActive(error);
        // The local countdown and Save remain available when status cannot be refreshed.
      });
    tick();
  };

  return { expire, refreshContext };
}
