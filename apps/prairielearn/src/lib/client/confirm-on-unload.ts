import {
  getComparableQuestionFormData,
  initializeQuestionFormState,
  isQuestionFormDirty,
} from './question-form.js';

/** Skip the next unload prompt across independently bundled question and timer scripts. */
export function skipNextFormConfirmation(): void {
  document.documentElement.dataset.skipNextFormConfirmation = 'true';
}

export function consumeSkipNextFormConfirmation(): boolean {
  const skip = document.documentElement.dataset.skipNextFormConfirmation === 'true';
  delete document.documentElement.dataset.skipNextFormConfirmation;
  return skip;
}

export function confirmOnUnload(form: HTMLFormElement): () => void {
  const cleanupFormState = initializeQuestionFormState(form);
  // Legacy Calculation answer fields live outside the footer form.
  const questionContainer = form.closest('.question-container')!;
  let pendingSubmission: Event | undefined;

  const handleSubmit = (event: SubmitEvent) => {
    if (event.isTrusted) pendingSubmission = event;
  };
  // Legacy Calculation clients call form.submit() through jQuery, bypassing submit events.
  const handleClick = (event: MouseEvent) => {
    if (!event.isTrusted || !form.querySelector('input.postData')) return;
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('button.question-save, button.question-grade')) {
      pendingSubmission = event;
    }
  };
  const resetSubmission = () => {
    pendingSubmission = undefined;
  };
  form.addEventListener('submit', handleSubmit, true);
  form.addEventListener('click', handleClick, true);
  questionContainer.addEventListener('input', resetSubmission);
  questionContainer.addEventListener('change', resetSubmission);
  window.addEventListener('pageshow', resetSubmission);

  // Check form state on unload
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    // Keep the accepted baseline intact until a successful response replaces the form.
    // Inspect the event here so later handlers can still cancel an attempted submission.
    const submitting = pendingSubmission && !pendingSubmission.defaultPrevented;
    resetSubmission();
    // Skip confirmation if explicitly requested (e.g., during intentional form submission)
    if (consumeSkipNextFormConfirmation() || submitting) {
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

  return () => {
    cleanupFormState();
    form.removeEventListener('submit', handleSubmit, true);
    form.removeEventListener('click', handleClick, true);
    questionContainer.removeEventListener('input', resetSubmission);
    questionContainer.removeEventListener('change', resetSubmission);
    window.removeEventListener('pageshow', resetSubmission);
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
