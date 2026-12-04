import { html } from '@prairielearn/html';

export function ExamGracePendingTabs() {
  return html`
    <div data-grace-pending-tabs hidden>
      <p>Save the unsaved work in these open tabs:</p>
      <ul data-grace-pending-questions></ul>
    </div>
  `;
}

export function ExamGraceStatus() {
  return html`
    <div data-exam-grace-status>
      <p id="exam-grace-message" role="status">Checking your saving period…</p>
      ${ExamGracePendingTabs()}
      <p data-grace-status-countdown hidden>
        Saving time remaining:
        <span id="exam-grace-countdown" role="timer" aria-label="Saving time remaining"></span>
      </p>
      <button type="button" class="btn btn-primary" id="exam-grace-retry" hidden>Try again</button>
    </div>
  `;
}
