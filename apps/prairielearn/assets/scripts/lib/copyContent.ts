export function copyContentModal(copyForm: HTMLFormElement | null) {
  if (!copyForm) return;

  const courseSelect = copyForm.querySelector<HTMLSelectElement>('select[name="to_course_id"]');
  courseSelect?.addEventListener('change', () => {
    const option = [...courseSelect.selectedOptions].at(0);

    if (!option) return;

    const linkButton = copyForm.querySelector<HTMLButtonElement>('button[value="link_question"]');
    if (linkButton) {
      linkButton.disabled =
        option.value === copyForm.querySelector<HTMLInputElement>('input[name="course_id"]')?.value;
    }
    copyForm.action = option.dataset.copyUrl ?? '';
    copyForm.querySelectorAll<HTMLInputElement>('input[name="__csrf_token"]').forEach((input) => {
      input.value = option.dataset.csrfToken ?? '';
    });
  });
}
