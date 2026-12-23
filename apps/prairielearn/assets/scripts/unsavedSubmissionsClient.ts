import { observe } from 'selector-observer';

import { decodeData, onDocumentReady } from '@prairielearn/browser-utils';

import { initializeUnsavedSubmissionRecovery } from './lib/unsavedSubmissionRecovery.js';
import { initializeUnsavedSubmissions } from './lib/unsavedSubmissions.js';

onDocumentReady(() => {
  const banner = document.getElementById('unsaved-submission-recovery');
  if (banner) {
    initializeUnsavedSubmissionRecovery(banner, decodeData('unsaved-submission-recovery-data'));
  }
  if (!document.getElementById('unsaved-submission-data')) return;

  const config =
    decodeData<Parameters<typeof initializeUnsavedSubmissions>[1]>('unsaved-submission-data');
  observe('.question-container form.question-form', {
    constructor: HTMLFormElement,
    initialize(form) {
      const cleanup = initializeUnsavedSubmissions(form, config);
      return { remove: () => cleanup() };
    },
  });
});
