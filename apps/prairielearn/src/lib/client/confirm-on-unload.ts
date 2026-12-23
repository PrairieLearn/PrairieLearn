/** Skip the next unload prompt across independently bundled question and timer scripts. */
export function skipNextFormConfirmation(): void {
  document.documentElement.dataset.skipNextFormConfirmation = 'true';
}

export function consumeSkipNextFormConfirmation(): boolean {
  const skip = document.documentElement.dataset.skipNextFormConfirmation === 'true';
  delete document.documentElement.dataset.skipNextFormConfirmation;
  return skip;
}
