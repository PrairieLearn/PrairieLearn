import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

import { initializeQuestionFormState, isQuestionFormDirty } from './questionForm.js';

const UNSAVED_ANSWERS_MODAL_ID = 'unsaved-answers-modal';

let skipNextConfirmation = false;

// The link whose click is being replayed after the user chose to leave.
let confirmedLink: HTMLAnchorElement | null = null;

/**
 * Disables the "unsaved changes" confirmation for the next page unload.
 * Call this immediately before intentionally navigating away (e.g., form submission).
 *
 * The flag auto-resets when the `beforeunload` event fires, so:
 * - If navigation succeeds: page unloads, flag doesn't matter
 * - If navigation is cancelled: flag is reset, subsequent attempts show confirmation
 * - If called without navigation: the next unload will skip confirmation once
 */
export function skipNextFormConfirmation(): void {
  skipNextConfirmation = true;
}

export function confirmOnUnload(form: HTMLFormElement): () => void {
  const cleanupFormState = initializeQuestionFormState(form);

  // Check form state on unload
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    // Skip confirmation if explicitly requested (e.g., during intentional form submission)
    if (skipNextConfirmation) {
      skipNextConfirmation = false; // Reset in case navigation doesn't happen
      return;
    }

    if (isQuestionFormDirty(form)) {
      // Best practice per MDN is to call preventDefault() and set returnValue for legacy support.
      // Safari on iOS does not support confirmation on beforeunload at all.
      // https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event#compatibility_notes
      event.preventDefault();
      // oxlint-disable-next-line typescript/no-deprecated -- https://developer.mozilla.org/en-US/docs/Web/API/Window/beforeunload_event#usage_notes
      event.returnValue = 'prompt';
    }
  };
  window.addEventListener('beforeunload', handleBeforeUnload);

  // Some browsers never show the `beforeunload` prompt (iOS Safari, kiosk and
  // lockdown browsers), so links also get a prompt that is part of the page.
  // The capture phase keeps other click handlers, like `disable-on-click`,
  // from running for a click that we block.
  const handleLinkClick = (event: MouseEvent) => {
    const link = getLeavingLink(event);
    if (link == null || link === confirmedLink || !isQuestionFormDirty(form)) return;
    event.preventDefault();
    event.stopPropagation();
    showUnsavedAnswersModal(form, link);
  };
  document.addEventListener('click', handleLinkClick, true);

  return () => {
    cleanupFormState();
    window.removeEventListener('beforeunload', handleBeforeUnload);
    document.removeEventListener('click', handleLinkClick, true);
  };
}

/** Returns the link that a click would follow in place of the current page, if any. */
function getLeavingLink(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  if (!(event.target instanceof Element)) return null;

  const link = event.target.closest('a');
  const href = link?.getAttribute('href');
  if (!link || !href || href.startsWith('#')) return null;
  if (link.hasAttribute('download') || link.dataset.bsToggle) return null;
  if (link.target && link.target !== '_self') return null;
  if (!['http:', 'https:'].includes(link.protocol)) return null;
  // A link to another place in this document does not unload the page.
  if (link.hash && link.href.split('#')[0] === window.location.href.split('#')[0]) return null;

  return link;
}

function showUnsavedAnswersModal(form: HTMLFormElement, link: HTMLAnchorElement) {
  if (document.getElementById(UNSAVED_ANSWERS_MODAL_ID)) return;

  const findSaveButton = () =>
    form.querySelector<HTMLButtonElement>('button.question-save:enabled');
  const canSave = findSaveButton() != null;
  const titleId = `${UNSAVED_ANSWERS_MODAL_ID}-title`;
  const modal = parseHTMLElement<HTMLDivElement>(
    document,
    html`
      <div
        class="modal fade"
        tabindex="-1"
        role="dialog"
        id="${UNSAVED_ANSWERS_MODAL_ID}"
        aria-labelledby="${titleId}"
      >
        <div class="modal-dialog" role="document">
          <div class="modal-content">
            <div class="modal-header">
              <h2 class="modal-title h4" id="${titleId}">Unsaved answer</h2>
            </div>
            <div class="modal-body">
              <p>
                You changed your answer to this question but did not save it. If you leave this
                page, your changes will be lost.
              </p>
              ${
                canSave
                  ? html`
                      <p class="mb-0">
                        Saving keeps you on this question so that you can check the saved answer.
                      </p>
                    `
                  : ''
              }
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-outline-danger js-leave" disabled>
                Leave without saving
              </button>
              <button
                type="button"
                class="btn btn-secondary js-stay"
                data-bs-dismiss="modal"
                disabled
              >
                Stay on this page
              </button>
              ${
                canSave
                  ? html`
                      <button type="button" class="btn btn-primary js-save" disabled>
                        Save answer
                      </button>
                    `
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `,
  );
  document.body.append(modal);

  const bootstrapModal = new window.bootstrap.Modal(modal);
  modal.addEventListener('shown.bs.modal', () => {
    // Bootstrap ignores `hide()` while the modal is still fading in, so the
    // buttons only become usable once it is fully shown.
    modal.querySelectorAll<HTMLButtonElement>('.modal-footer button').forEach((button) => {
      button.disabled = false;
    });
    modal.querySelector<HTMLButtonElement>('.js-stay')?.focus();
  });
  modal.addEventListener('hidden.bs.modal', () => {
    bootstrapModal.dispose();
    modal.remove();
    link.focus();
  });
  modal.querySelector('.js-leave')?.addEventListener('click', () => {
    // A link that starts a download leaves the page in place, so hide the modal.
    bootstrapModal.hide();
    skipNextFormConfirmation();
    // Replaying the click runs the link's own click handlers, which
    // `location.assign()` would skip, and lets the browser follow the link.
    confirmedLink = link;
    link.click();
    confirmedLink = null;
  });
  modal.querySelector('.js-save')?.addEventListener('click', () => {
    // Saving once the modal is gone leaves any browser validation message on
    // the form visible and focused. Clicking the real button keeps the form's
    // own click and submit handlers. The button is looked up again because
    // the question footer can be replaced while the modal is open.
    modal.addEventListener('hidden.bs.modal', () => findSaveButton()?.click(), { once: true });
    bootstrapModal.hide();
  });
  bootstrapModal.show();
}
