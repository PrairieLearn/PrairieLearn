import type { ServerClock } from './serverClock.js';

interface CountdownUpdate {
  serverRemainingMS: number;
  serverTimeLimitMS: number;
  serverNow?: string;
}

export function setupCountdown<T extends CountdownUpdate>(options: {
  displaySelector: string;
  progressSelector: string;
  initialServerRemainingMS: number;
  initialServerTimeLimitMS: number;
  serverUpdateURL?: string;
  serverClock?: ServerClock;
  confirmExpiryWithServer?: boolean;
  signal?: AbortSignal;
  onTimerOut?: () => void;
  serverUpdateHeaders?: HeadersInit;
  onServerUpdate?: (data: T) => void;
  onRemainingTime?: Record<number, () => void>;
  onServerUpdateFail?: (remainingMS: number) => void;
  getBackgroundColor?: (remainingSec: number) => string;
}): void {
  const countdownDisplay = document.querySelector<HTMLElement>(options.displaySelector);
  const countdownProgress = document.querySelector<HTMLElement>(options.progressSelector);

  if (!countdownDisplay || !countdownProgress) return;

  let serverRemainingMS: number;
  let serverTimeLimitMS: number;
  let lastRemainingMS: number = options.initialServerRemainingMS;
  let clientStart: number;
  let monotonicStart: number;
  let lastSample: { serverNow?: string; requestedAt: number } | undefined;
  let updateServerIfExpired = options.confirmExpiryWithServer ?? true;
  let nextCountdownDisplayTimeoutId: ReturnType<typeof setTimeout> | null = null;
  let serverUpdateIntervalId: ReturnType<typeof setInterval> | null = null;

  countdownProgress.classList.add('progress');
  countdownProgress.innerHTML = '<div class="progress-bar bg-primary"></div>';
  const countdownProgressBar = countdownProgress.querySelector('div');

  handleServerResponseRemainingMS({
    serverRemainingMS: options.initialServerRemainingMS,
    serverTimeLimitMS: options.initialServerTimeLimitMS,
  });
  if (options.signal?.aborted) return;

  if (options.serverUpdateURL) {
    serverUpdateIntervalId = setInterval(updateServerRemainingMS, 60000);
  }

  // Clean up intervals/timeouts when aborted
  options.signal?.addEventListener('abort', () => {
    clearInterval(serverUpdateIntervalId ?? undefined);
    clearTimeout(nextCountdownDisplayTimeoutId ?? undefined);
  });

  function handleServerResponseRemainingMS(data: CountdownUpdate, sampleAgeMS = 0) {
    if (options.signal?.aborted) return;
    serverRemainingMS = data.serverRemainingMS - sampleAgeMS;
    serverTimeLimitMS = data.serverTimeLimitMS;
    clientStart = Date.now();
    monotonicStart = performance.now();

    if (serverRemainingMS <= 0) {
      options.onTimerOut?.();
      updateServerIfExpired = false;
    } else {
      displayCountdown();
    }
  }

  function getRemainingMS() {
    // Wall time also advances through sleep on platforms where performance.now() pauses.
    const elapsed = Math.max(
      Date.now() - clientStart,
      options.serverClock ? performance.now() - monotonicStart : 0,
    );
    return Math.max(0, serverRemainingMS - elapsed);
  }

  function updateServerRemainingMS() {
    if (options.serverUpdateURL) {
      const requestedAt = performance.now();
      fetch(options.serverUpdateURL, {
        signal: options.signal,
        headers: options.serverUpdateHeaders,
      })
        .then(async (response) => {
          const data: T = await response.json();
          if (options.signal?.aborted) return;
          let sampleAgeMS = 0;
          if (options.serverClock) {
            // Polls may overlap. Compare server samples before replacing the timer or its grant.
            if (lastSample) {
              const older =
                data.serverNow && lastSample.serverNow && data.serverNow !== lastSample.serverNow
                  ? data.serverNow < lastSample.serverNow
                  : requestedAt < lastSample.requestedAt;
              if (older) return;
            }
            lastSample = { serverNow: data.serverNow, requestedAt };
            const sampledAt = data.serverNow
              ? options.serverClock.observeSample(data.serverNow, requestedAt)
              : requestedAt;
            sampleAgeMS = performance.now() - sampledAt;
          }
          options.onServerUpdate?.(data);
          handleServerResponseRemainingMS(data, sampleAgeMS);
        })
        .catch((err) => {
          // Don't handle abort errors - they're expected during cleanup
          if (err.name === 'AbortError') return;

          console.error('Error retrieving remaining time', err);
          const remainingMS = getRemainingMS();
          options.onServerUpdateFail?.(remainingMS);
          if (remainingMS <= 0) {
            updateServerIfExpired = false;
          }
          displayCountdown();
        });
    }
  }

  function displayCountdown() {
    if (options.signal?.aborted) return;
    if (!countdownProgressBar || !countdownDisplay) return;

    const remainingMS = getRemainingMS();
    const remainingSec = Math.floor(remainingMS / 1000);
    const remainingMin = Math.floor(remainingSec / 60);
    const perc = 100 - Math.max(0, Math.min(100, (remainingMS / serverTimeLimitMS) * 100));
    const backgroundColor = options.getBackgroundColor?.(remainingSec) || 'bg-info';

    countdownProgressBar.style.width = perc + '%';
    countdownProgressBar.className = 'progress-bar ' + backgroundColor;
    countdownDisplay.innerText = remainingSec >= 60 ? remainingMin + ' min' : remainingSec + ' sec';

    if (remainingMS > 0) {
      // Perform any timer-based callbacks falling between last and current tick
      if (options.onRemainingTime) {
        for (const time in options.onRemainingTime) {
          if (remainingMS <= +time && +time < lastRemainingMS) {
            options.onRemainingTime[time]();
          }
        }
      }
      lastRemainingMS = remainingMS;
      // cancel any existing scheduled call to displayCountdown
      if (nextCountdownDisplayTimeoutId != null) clearTimeout(nextCountdownDisplayTimeoutId);
      // reschedule for the next half-second time
      nextCountdownDisplayTimeoutId = setTimeout(displayCountdown, (remainingMS - 500) % 1000);
    } else if (options.serverUpdateURL && updateServerIfExpired) {
      // If the timer runs out, trigger a new server update to confirm before closing
      updateServerRemainingMS();
    } else {
      options.onTimerOut?.();
    }
  }
}
