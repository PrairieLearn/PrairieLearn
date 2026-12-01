import {
  getComparableQuestionFormData,
  initializeQuestionFormState,
  isQuestionFormDirty,
} from './question-form.js';

let skipNextConfirmation = false;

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

/** Call from a `beforeunload` handler that would otherwise ask for confirmation. */
export function consumeSkippedFormConfirmation(): boolean {
  const skipped = skipNextConfirmation;
  skipNextConfirmation = false; // Reset in case navigation doesn't happen
  return skipped;
}

export function confirmOnUnload(form: HTMLFormElement): () => void {
  const cleanupFormState = initializeQuestionFormState(form);

  // Check form state on unload
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    // Skip confirmation if explicitly requested (e.g., during intentional form submission)
    if (consumeSkippedFormConfirmation()) return;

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

  return () => {
    cleanupFormState();
    window.removeEventListener('beforeunload', handleBeforeUnload);
  };
}

/**
 * Reports whether the form has unsaved answers whenever that changes. Unlike
 * `confirmOnUnload`, this does not wait for the page to unload: an application
 * page cannot synchronously ask a question in another document, and Safari does
 * not show unload prompts from cross-origin frames.
 */
export function trackQuestionFormChanges(
  form: HTMLFormElement,
  onChange: (dirty: boolean) => void,
): () => void {
  let dirty = false;
  let savedEntries: [string, string][] | undefined;
  let pendingCheck: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(() => scheduleCheck());

  function check() {
    pendingCheck = undefined;
    const saved = savedEntries;
    if (!saved) return;
    // Compare entries rather than the encoded string `confirmOnUnload` compares.
    // That comparison runs once, on unload; this one runs after every change, and
    // encoding large answers such as uploaded files took tens of milliseconds per
    // keystroke. Encoding is one-to-one, so both comparisons agree.
    const entries = Array.from(getComparableQuestionFormData(form));
    const changed =
      entries.length !== saved.length ||
      entries.some(([name, value], i) => name !== saved[i][0] || value !== saved[i][1]);
    // Building form data runs `formdata` handlers, which may set the inputs they
    // update. Those changes must not schedule another check.
    observer.takeRecords();
    if (changed !== dirty) {
      dirty = changed;
      onChange(dirty);
    }
  }

  // Elements may update their inputs after the event that changed the answer,
  // so check in a later task. Repeated changes in one task share a check.
  function scheduleCheck() {
    pendingCheck ??= setTimeout(check, 0);
  }

  // Decode the saved state when it changes, not on every check. Reading it from
  // the form keeps updates for deferred initial values.
  const stopWatching = initializeQuestionFormState(form, () => {
    if (form.dataset.originalFormData === undefined) return;
    savedEntries = Array.from(new URLSearchParams(form.dataset.originalFormData));
    scheduleCheck();
  });
  const events = ['input', 'change', 'keyup', 'pointerup', 'drop'];
  events.forEach((type) => form.addEventListener(type, scheduleCheck, { capture: true }));
  // Elements often store answers in hidden inputs, whose `value` property is
  // reflected to the attribute, and may add inputs after initialization.
  observer.observe(form, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['value'],
  });

  return () => {
    clearTimeout(pendingCheck);
    stopWatching();
    events.forEach((type) => form.removeEventListener(type, scheduleCheck, { capture: true }));
    observer.disconnect();
  };
}
