import type { Collapse } from 'bootstrap';

// Bootstrap is loaded globally by the page layout.
declare const bootstrap: { Collapse: typeof Collapse };

/**
 * Opens or closes the rubric editor on the grading page. The editor is a
 * Bootstrap collapse, so its show and hide events still fire.
 */
export function setRubricEditorOpen(open: boolean): void {
  const panel = document.getElementById('rubric-setting');
  if (!panel) return;
  const collapse = bootstrap.Collapse.getOrCreateInstance(panel, { toggle: false });
  if (open) {
    collapse.show();
  } else {
    collapse.hide();
  }
}

/** Whether the rubric editor is open, or opening or closing. */
export function isRubricEditorOpen(): boolean {
  const panel = document.getElementById('rubric-setting');
  return (
    panel != null && (panel.classList.contains('show') || panel.classList.contains('collapsing'))
  );
}
