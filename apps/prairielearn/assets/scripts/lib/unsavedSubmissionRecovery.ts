import { TRPCClientError } from '@trpc/client';

import { skipNextFormConfirmation } from '../../../src/lib/client/confirm-on-unload.js';
import {
  type InstanceQuestionTrpcClientOptions,
  createInstanceQuestionTrpcClient,
} from '../../../src/trpc/instanceQuestion/client.js';

export function initializeUnsavedSubmissionRecovery(
  banner: HTMLElement,
  config: InstanceQuestionTrpcClientOptions & { variantId: string; revision: string },
) {
  const client = createInstanceQuestionTrpcClient(config);
  const actions = banner.querySelector<HTMLFieldSetElement>('[data-recovery-actions]')!;
  const error = banner.querySelector<HTMLElement>('[data-recovery-error]')!;
  const input = { variant_id: config.variantId, revision: config.revision };

  actions.addEventListener('click', async (event) => {
    if (actions.disabled || !(event.target instanceof Element)) return;
    const action = event.target.closest<HTMLButtonElement>('button[data-action]')?.dataset.action;
    if (action !== 'restore' && action !== 'dismiss') return;

    actions.disabled = true;
    error.hidden = true;
    // Once the student acts on the draft, a failed request must not let the
    // collection timer replace it while the student is deciding what to do.
    banner.dataset.keepDraft = 'true';
    try {
      if (action === 'restore') {
        await client.unsavedSubmissions.restore.mutate(input);
        skipNextFormConfirmation();
        window.location.reload();
      } else {
        await client.unsavedSubmissions.dismiss.mutate(input);
        banner.remove();
      }
    } catch (err) {
      if (err instanceof TRPCClientError && err.data?.code === 'NOT_FOUND') {
        if (action === 'restore') {
          error.classList.replace('alert-danger', 'alert-info');
          error.textContent =
            'This draft is no longer available. Your current answers are unchanged.';
          error.hidden = false;
          banner.before(error);
        }
        banner.remove();
        return;
      }
      const replacementNote = banner.querySelector<HTMLElement>('[data-recovery-replacement]');
      if (replacementNote) replacementNote.hidden = true;
      error.textContent =
        err instanceof TRPCClientError && err.data
          ? err.message
          : 'Unable to reach the server. Check your connection and try again.';
      error.hidden = false;
      actions.disabled = false;
    }
  });
}
