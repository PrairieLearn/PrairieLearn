import { html } from '@prairielearn/html';

export function playerMarkup({
  id,
  label = '',
  limited = false,
}: {
  id: string;
  label?: string;
  limited?: boolean;
}) {
  return html`<div class="pl-audio-player mx-auto mb-3 text-start w-100" id="pl-audio-player-${id}">
    ${
      label
        ? html` <p class="fw-semibold mb-1 ms-3" id="pl-audio-player-label-${id}">${label}</p> `
        : ''
    }
    <audio
      hidden
      preload="metadata"
      aria-describedby="pl-audio-player-status-${id}"
      ${label ? html`aria-labelledby="pl-audio-player-label-${id}"` : ''}
      ${!label ? html`aria-label="Audio playback controls"` : ''}
    >
      Your browser cannot play this audio file.
    </audio>
    <div
      class="pl-audio-player-controls d-flex flex-wrap flex-sm-nowrap align-items-center gap-1 gap-sm-2 bg-body-tertiary border rounded-5 px-2 px-sm-3 py-2"
      role="group"
      ${label ? html`aria-labelledby="pl-audio-player-label-${id}"` : ''}
      ${!label ? html`aria-label="Audio playback controls"` : ''}
    >
      <span
        class="pl-audio-player-main-controls d-flex align-items-center gap-1 gap-sm-2 flex-grow-1"
      >
        <span class="d-flex align-items-center gap-1 flex-shrink-0">
          <button
            class="pl-audio-player-skip pl-audio-player-skip-backward btn btn-sm d-inline-flex align-items-center justify-content-center border-0 rounded-circle"
            type="button"
            aria-label="Back 5 seconds"
            hidden
            disabled
          >
            <svg
              class="pl-audio-player-icon pl-audio-player-icon-skip pe-none"
              viewBox="0 0 24 24"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M5.5 6.5A8 8 0 1 1 4 15.5M5.5 2.5v4h4"></path>
              <text x="12" y="16" text-anchor="middle">5</text>
            </svg>
          </button>
          <span class="d-inline-flex align-items-center gap-1 gap-sm-2">
            <span
              class="pl-audio-player-control-lock pl-audio-player-play-lock d-inline-flex position-relative"
              role="group"
              tabindex="-1"
            >
              <button
                class="pl-audio-player-play btn btn-outline-secondary btn-sm d-inline-flex align-items-center justify-content-center rounded-pill"
                type="button"
                aria-label="Play"
                aria-describedby="${limited ? html`pl-audio-player-playback-limit-${id} ` : ''}pl-audio-player-playback-notice-${id} pl-audio-player-status-${id}"
                data-icon="play"
              >
                <svg
                  class="pl-audio-player-icon pl-audio-player-icon-play pe-none"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M5 3.5 12.5 8 5 12.5Z"></path>
                </svg>
                <svg
                  class="pl-audio-player-icon pl-audio-player-icon-pause pe-none"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  focusable="false"
                >
                  <rect x="4" y="3" width="3" height="10" rx="0.5"></rect>
                  <rect x="9" y="3" width="3" height="10" rx="0.5"></rect>
                </svg>
                <svg
                  class="pl-audio-player-icon pl-audio-player-icon-loading pe-none"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  focusable="false"
                >
                  <circle cx="8" cy="8" r="5.5"></circle>
                </svg>
              </button>
              <span
                class="pl-audio-player-tooltip pl-audio-player-play-tooltip position-absolute start-0 pe-none text-wrap z-1 bg-dark text-white rounded px-2 py-1 small shadow-sm"
                id="pl-audio-player-play-tooltip-${id}"
                role="tooltip"
              ></span>
            </span>
            ${
              limited
                ? html`
                    <span
                      class="pl-audio-player-playback-limit d-inline-flex align-items-center lh-1 text-muted text-nowrap"
                      id="pl-audio-player-playback-limit-${id}"
                      role="status"
                    >
                      <span class="visually-hidden">Playback limit:</span>
                      <span class="pl-audio-player-remaining"></span>
                    </span>
                  `
                : ''
            }
          </span>
          <button
            class="pl-audio-player-skip pl-audio-player-skip-forward btn btn-sm d-inline-flex align-items-center justify-content-center border-0 rounded-circle"
            type="button"
            aria-label="Forward 5 seconds"
            hidden
            disabled
          >
            <svg
              class="pl-audio-player-icon pl-audio-player-icon-skip pe-none"
              viewBox="0 0 24 24"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M5.5 6.5A8 8 0 1 1 4 15.5M5.5 2.5v4h4"
                transform="translate(24 0) scale(-1 1)"
              ></path>
              <text x="12" y="16" text-anchor="middle">5</text>
            </svg>
          </button>
        </span>
        <span
          class="pl-audio-player-control-lock pl-audio-player-seek-lock d-inline-flex position-relative"
          role="group"
          tabindex="-1"
        >
          <input
            class="pl-audio-player-seek m-0 w-100"
            type="range"
            min="0"
            max="0"
            step="0.01"
            value="0"
            aria-label="Seek"
          />
          <span
            class="pl-audio-player-test-sound-progress d-flex align-items-center justify-content-center position-absolute top-0 bottom-0 start-0 end-0 pe-none"
            aria-hidden="true"
          >
            <svg
              class="pl-audio-player-icon pl-audio-player-icon-test-sound pe-none"
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M4 5.7a4.3 4.3 0 1 1 8.6 0c0 4-4 4-4 6.6a2.3 2.3 0 0 1-4.6 0"></path>
              <path d="M10.3 5.7a2 2 0 1 0-4 0v.7a1.3 1.3 0 0 0 1.3 1.3H8"></path>
            </svg>
            <span class="pl-audio-player-test-sound-dot rounded-circle flex-shrink-0"></span>
            <span class="pl-audio-player-test-sound-dot rounded-circle flex-shrink-0"></span>
            <span class="pl-audio-player-test-sound-dot rounded-circle flex-shrink-0"></span>
          </span>
          <span
            class="pl-audio-player-tooltip pl-audio-player-seek-tooltip position-absolute start-50 translate-middle-x pe-none text-wrap z-1 bg-dark text-white rounded px-2 py-1 small shadow-sm"
            id="pl-audio-player-seek-tooltip-${id}"
            role="tooltip"
          ></span>
        </span>
      </span>
      <span
        class="pl-audio-player-time d-inline-flex align-items-center flex-shrink-0 lh-1 text-muted text-nowrap"
        aria-live="off"
      >
        0:00 / 0:00
      </span>
      <span
        class="pl-audio-player-audio-buttons d-inline-flex align-items-center gap-sm-1 flex-shrink-0"
        role="group"
        aria-label="Audio controls"
      >
        <span
          class="pl-audio-player-mute-control d-inline-flex align-items-center position-relative rounded-pill pe-1"
        >
          <button
            class="pl-audio-player-mute btn btn-sm d-inline-flex align-items-center justify-content-center flex-shrink-0 border-0 rounded-start-pill rounded-end-0 p-1"
            type="button"
            aria-label="Mute"
            data-icon="volume"
          >
            <svg
              class="pl-audio-player-icon pl-audio-player-icon-volume pe-none"
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M2.5 6h2L8 3v10l-3.5-3h-2Z"></path>
              <path d="M10.5 5.5a3.5 3.5 0 0 1 0 5"></path>
              <path d="M12.5 3.5a6 6 0 0 1 0 9"></path>
            </svg>
            <svg
              class="pl-audio-player-icon pl-audio-player-icon-muted pe-none"
              viewBox="0 0 16 16"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M2.5 6h2L8 3v10l-3.5-3h-2Z"></path>
              <path d="m10.5 6 3.5 4"></path>
              <path d="m14 6-3.5 4"></path>
            </svg>
          </button>
          <input
            class="pl-audio-player-volume flex-shrink-0 m-0 p-0 bg-transparent"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value="1"
            aria-label="Volume"
          />
        </span>
        ${
          limited
            ? html`
                <span
                  class="pl-audio-player-test-sound-control d-inline-flex flex-shrink-0 position-relative"
                >
                  <button
                    class="pl-audio-player-test-sound btn btn-sm d-inline-flex align-items-center justify-content-center border-0 rounded-circle p-1"
                    type="button"
                    aria-label="Play test sound"
                    aria-describedby="pl-audio-player-test-sound-tooltip-${id}"
                  >
                    <svg
                      class="pl-audio-player-icon pl-audio-player-icon-test-sound pe-none"
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      focusable="false"
                    >
                      <path d="M4 5.7a4.3 4.3 0 1 1 8.6 0c0 4-4 4-4 6.6a2.3 2.3 0 0 1-4.6 0"></path>
                      <path d="M10.3 5.7a2 2 0 1 0-4 0v.7a1.3 1.3 0 0 0 1.3 1.3H8"></path>
                    </svg>
                  </button>
                  <span
                    class="pl-audio-player-tooltip pl-audio-player-test-sound-tooltip position-absolute end-0 pe-none text-wrap z-1 bg-dark text-white rounded px-2 py-1 small shadow-sm"
                    id="pl-audio-player-test-sound-tooltip-${id}"
                    role="tooltip"
                  >
                    Check audio
                  </span>
                </span>
              `
            : ''
        }
      </span>
    </div>
    <p class="pl-audio-player-message small mb-0 ms-3" aria-live="polite">
      <span
        class="pl-audio-player-playback-notice text-warning-emphasis"
        id="pl-audio-player-playback-notice-${id}"
        hidden
      ></span>
      <span class="pl-audio-player-status text-danger" id="pl-audio-player-status-${id}"></span>
    </p>
  </div>`;
}
