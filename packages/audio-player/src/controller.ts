export interface AudioPlayerOptions {
  source: string | Blob;
  label?: string;
  maxPlays?: number | null;
  allowPause?: boolean;
  allowSeeking?: boolean;
  tracking?: { input: HTMLInputElement; storageKey: string | null };
}

export interface AudioPlayerHandle {
  pause: () => void;
  destroy: () => void;
}

interface VolumePreference {
  volume: number;
  lastAudibleVolume: number;
}

const VOLUME_STORAGE_KEY = 'pl-audio-player:volume:v1';
const MUTED_PLAYBACK_MESSAGE = 'Unmute or increase the volume to play.';
const TEST_TONE_LEVELS = [0.16, 0.32, 0.64];
const TEST_TONE_DURATION = 0.2;
const TEST_TONE_GAP = 0.08;
const TEST_TONE_PADDING = 0.3;
const runtimes = new WeakMap<Document, PlayerRuntime>();

function isVolume(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isAudibleVolume(value: unknown): value is number {
  return isVolume(value) && value > 0;
}

function formatTime(value: number) {
  if (!Number.isFinite(value) || value < 0) return '0:00';
  const seconds = Math.floor(value % 60)
    .toString()
    .padStart(2, '0');
  const minutes = Math.floor(value / 60);
  if (minutes < 60) return `${minutes}:${seconds}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${seconds}`;
}

class PlayerRuntime {
  readonly controllers = new Set<AudioPlayerController>();
  readonly storage: Storage | null;
  readonly observer: MutationObserver;
  preference: VolumePreference | null = null;
  audioContext: AudioContext | null = null;

  constructor(readonly document: Document) {
    try {
      this.storage = document.defaultView!.localStorage;
    } catch {
      this.storage = null;
    }
    try {
      const value = JSON.parse(this.storage?.getItem(VOLUME_STORAGE_KEY) ?? 'null');
      if (isVolume(value?.volume)) {
        this.preference = {
          volume: value.volume,
          lastAudibleVolume: isAudibleVolume(value.lastAudibleVolume)
            ? value.lastAudibleVolume
            : isAudibleVolume(value.volume)
              ? value.volume
              : 1,
        };
      }
    } catch {
      // Storage can be blocked or contain an older preference format.
    }
    this.observer = new document.defaultView!.MutationObserver(() => {
      // Wait for the mutation batch so moving an existing player preserves playback.
      for (const controller of this.controllers) {
        if (!controller.container.isConnected) controller.destroy();
      }
    });
  }

  register(controller: AudioPlayerController) {
    if (this.controllers.size === 0) {
      this.observer.observe(this.document, { childList: true, subtree: true });
    }
    this.controllers.add(controller);
    if (this.preference) controller.applyVolumePreference(this.preference);
  }

  unregister(controller: AudioPlayerController) {
    this.controllers.delete(controller);
    if (this.controllers.size === 0) this.observer.disconnect();
  }

  requestPlayback(controller: AudioPlayerController) {
    const conflicts = [...this.controllers].filter(
      (other) => other !== controller && !other.media.paused && !other.media.ended,
    );
    if (conflicts.some((other) => !other.allowPause)) return false;
    for (const other of conflicts) other.pause();
    return true;
  }

  updateVolume(volume: number) {
    if (!isVolume(volume)) return;
    this.preference = {
      volume,
      lastAudibleVolume: isAudibleVolume(volume)
        ? volume
        : (this.preference?.lastAudibleVolume ?? 1),
    };
    try {
      this.storage?.setItem(VOLUME_STORAGE_KEY, JSON.stringify(this.preference));
    } catch {
      // Storage can be disabled, full, or blocked by browser privacy settings.
    }
    for (const controller of this.controllers) controller.applyVolumePreference(this.preference);
  }
}

export class AudioPlayerController implements AudioPlayerHandle {
  readonly media: HTMLAudioElement;
  readonly allowPause: boolean;
  readonly allowSeeking: boolean;
  readonly maxPlays: number | null;
  readonly runtime: PlayerRuntime;
  readonly view: NonNullable<Document['defaultView']>;
  readonly abortController: AbortController;
  readonly playLock: HTMLElement;
  readonly playButton: HTMLButtonElement;
  readonly playTooltip: HTMLElement;
  readonly skipBackward: HTMLButtonElement;
  readonly skipForward: HTMLButtonElement;
  readonly seekLock: HTMLElement;
  readonly seek: HTMLInputElement;
  readonly seekTooltip: HTMLElement;
  readonly time: HTMLElement;
  readonly testSoundControl: HTMLElement | null;
  readonly testSoundButton: HTMLButtonElement | null;
  readonly testSoundDots: NodeListOf<HTMLElement>;
  readonly muteControl: HTMLElement;
  readonly muteButton: HTMLButtonElement;
  readonly volume: HTMLInputElement;
  readonly playbackNotice: HTMLElement;
  readonly remaining: HTMLElement | null;
  readonly status: HTMLElement;
  playsUsed = 0;
  sessionActive = false;
  lastAllowedTime = 0;
  lastAudibleVolume = 1;
  lastAppliedVolume = 1;
  lastAppliedMuted = false;
  internalPause = false;
  loading: boolean;
  destroyed = false;
  objectUrl: string | null = null;
  testSoundPlaying = false;
  testSoundVolume = 0;
  testSoundAnimationFrame: number | null = null;
  testOscillator: OscillatorNode | null = null;

  constructor(
    readonly container: HTMLElement,
    readonly options: AudioPlayerOptions,
  ) {
    const find = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
    this.view = container.ownerDocument.defaultView!;
    this.abortController = new this.view.AbortController();
    let runtime = runtimes.get(container.ownerDocument);
    if (!runtime) {
      runtime = new PlayerRuntime(container.ownerDocument);
      runtimes.set(container.ownerDocument, runtime);
    }
    this.runtime = runtime;
    this.maxPlays = options.maxPlays ?? null;
    this.allowPause = options.allowPause ?? true;
    this.allowSeeking = options.allowSeeking ?? this.maxPlays === null;
    this.media = find<HTMLAudioElement>('audio');
    this.playLock = find('.pl-audio-player-play-lock');
    this.playButton = find('.pl-audio-player-play');
    this.playTooltip = find('.pl-audio-player-play-tooltip');
    this.skipBackward = find('.pl-audio-player-skip-backward');
    this.skipForward = find('.pl-audio-player-skip-forward');
    this.seekLock = find('.pl-audio-player-seek-lock');
    this.seek = find('.pl-audio-player-seek');
    this.seekTooltip = find('.pl-audio-player-seek-tooltip');
    this.time = find('.pl-audio-player-time');
    this.testSoundControl = container.querySelector('.pl-audio-player-test-sound-control');
    this.testSoundButton = container.querySelector('.pl-audio-player-test-sound');
    this.testSoundDots = container.querySelectorAll('.pl-audio-player-test-sound-dot');
    this.muteControl = find('.pl-audio-player-mute-control');
    this.muteButton = find('.pl-audio-player-mute');
    this.volume = find('.pl-audio-player-volume');
    this.playbackNotice = find('.pl-audio-player-playback-notice');
    this.remaining = container.querySelector('.pl-audio-player-remaining');
    this.status = find('.pl-audio-player-status');
    if (typeof options.source === 'string') {
      this.media.src = options.source;
    } else {
      this.objectUrl = this.view.URL.createObjectURL(options.source);
      this.media.src = this.objectUrl;
    }
    this.loading = this.media.readyState < 1;
    this.lastAudibleVolume = isAudibleVolume(this.media.volume) ? this.media.volume : 1;
    this.lastAppliedVolume = this.media.volume;
    this.lastAppliedMuted = this.media.muted;
    const submitted = Number(options.tracking?.input.value);
    const submittedPlays = Number.isInteger(submitted) && submitted >= 0 ? submitted : 0;
    const persistedPlays = this.#readPersistedPlays();
    this.playsUsed = Math.max(submittedPlays, persistedPlays);
    this.#syncInput();
    // A submitted count may be newer than local storage after storage loss.
    if (submittedPlays > persistedPlays) this.#persist();
    this.#bind();
    this.runtime.register(this);
    this.#renderState();
    if (this.media.error) this.#onError();
  }

  get remainingPlays() {
    return this.maxPlays === null ? null : Math.max(0, this.maxPlays - this.playsUsed);
  }

  pause = () => this.media.pause();

  destroy = () => {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.runtime.unregister(this);
    this.media.pause();
    this.media.removeAttribute('src');
    this.media.load();
    if (this.objectUrl !== null) this.view.URL.revokeObjectURL(this.objectUrl);
    this.testOscillator?.stop();
    this.#resetTestSound();
  };

  #readPersistedPlays() {
    const key = this.options.tracking?.storageKey;
    if (!key) return 0;
    try {
      const value = JSON.parse(this.runtime.storage?.getItem(key) ?? 'null');
      return Number.isInteger(value?.playsUsed) && value.playsUsed >= 0 ? value.playsUsed : 0;
    } catch {
      return 0;
    }
  }

  #syncInput() {
    if (this.options.tracking) this.options.tracking.input.value = String(this.playsUsed);
  }

  #syncPersistedPlays() {
    this.playsUsed = Math.max(this.playsUsed, this.#readPersistedPlays());
    this.#syncInput();
  }

  #persist() {
    this.#syncInput();
    const key = this.options.tracking?.storageKey;
    if (!key) return;
    try {
      this.runtime.storage?.setItem(key, JSON.stringify({ playsUsed: this.playsUsed }));
    } catch {
      // Storage can be disabled, full, or blocked by browser privacy settings.
    }
  }

  #setUnloadDirty(dirty: boolean) {
    if (this.maxPlays === null || !this.options.tracking) return;
    if (dirty) this.options.tracking.input.removeAttribute('data-skip-unload-check');
    else this.options.tracking.input.setAttribute('data-skip-unload-check', 'true');
  }

  #bind() {
    const signal = this.abortController.signal;
    const playbackCount = this.options.tracking?.input;
    playbackCount?.form?.addEventListener(
      'formdata',
      (event) => {
        this.#syncPersistedPlays();
        event.formData.set(playbackCount.name, playbackCount.value);
      },
      { signal },
    );
    const mediaHandlers: Record<string, () => void> = {
      loadstart: () => this.#setLoading(true),
      play: () => this.#onPlay(),
      playing: () => this.#onPlaying(),
      pause: () => this.#onPause(),
      ended: () => this.#onEnded(),
      loadedmetadata: () => this.#renderProgress(),
      canplay: () => this.#setLoading(false),
      waiting: () => this.#setLoading(true),
      durationchange: () => this.#renderProgress(),
      timeupdate: () => this.#onTimeUpdate(),
      seeking: () => this.#onSeeking(),
      volumechange: () => this.#onVolumeChange(),
      error: () => this.#onError(),
    };
    for (const [name, handler] of Object.entries(mediaHandlers)) {
      this.media.addEventListener(name, handler, { signal });
    }
    this.playButton.addEventListener('click', () => this.#togglePlayback(), { signal });
    this.skipBackward.addEventListener('click', () => this.#seekTo(this.media.currentTime - 5), {
      signal,
    });
    this.skipForward.addEventListener('click', () => this.#seekTo(this.media.currentTime + 5), {
      signal,
    });
    this.seek.addEventListener('input', () => this.#seekTo(Number(this.seek.value)), { signal });
    this.testSoundButton?.addEventListener('click', () => void this.#playTestSound(), { signal });
    this.muteButton.addEventListener('click', () => this.#toggleMuted(), { signal });
    this.volume.addEventListener('input', () => this.#onVolumeInput(), { signal });
    this.#bindLockout(this.playLock);
    this.#bindLockout(this.seekLock);
  }

  applyVolumePreference(preference: VolumePreference) {
    this.lastAudibleVolume = preference.lastAudibleVolume;
    if (this.media.volume !== preference.volume) this.media.volume = preference.volume;
    this.lastAppliedVolume = preference.volume;
    this.lastAppliedMuted = this.media.muted;
    this.#renderState();
  }

  #setStatus(message: string) {
    this.status.textContent = message;
  }

  #setLoading(loading: boolean) {
    if (this.loading === loading) return;
    this.loading = loading;
    this.#renderState();
  }

  #bindLockout(lock: HTMLElement) {
    const signal = this.abortController.signal;
    const warn = (event: Event) => {
      if (lock.dataset.locked !== 'true') return;
      event.preventDefault();
      event.stopPropagation();
      const message = lock.dataset.lockoutMessage;
      if (!message) return;
      const exhausted = lock === this.playLock && this.remainingPlays === 0 && !this.sessionActive;
      this.#setStatus(exhausted ? '' : message);
      lock.dataset.showTooltip = 'true';
    };
    lock.addEventListener('click', warn, { signal });
    lock.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Enter' || event.key === ' ') warn(event);
      },
      { signal },
    );
    for (const event of ['blur', 'mouseleave']) {
      lock.addEventListener(
        event,
        () => {
          lock.dataset.showTooltip = 'false';
        },
        { signal },
      );
    }
  }

  #setLockedControl(
    lock: HTMLElement,
    control: HTMLButtonElement | HTMLInputElement,
    tooltip: HTMLElement,
    locked: boolean,
    message: string,
    label: string,
  ) {
    control.disabled = locked;
    lock.dataset.locked = String(locked);
    lock.dataset.lockoutMessage = locked ? message : '';
    lock.tabIndex = locked ? 0 : -1;
    lock.setAttribute('aria-disabled', String(locked));
    if (locked) lock.setAttribute('aria-label', `${label}. ${message}`);
    else lock.removeAttribute('aria-label');
    lock.dataset.showTooltip = 'false';
    tooltip.textContent = locked ? message : '';
  }

  #renderProgress() {
    const duration = Number.isFinite(this.media.duration) ? this.media.duration : 0;
    const currentTime = Number.isFinite(this.media.currentTime) ? this.media.currentTime : 0;
    this.seek.max = String(duration);
    this.seek.value = String(Math.min(currentTime, duration));
    this.seek.style.setProperty(
      '--pl-audio-player-progress',
      `${duration > 0 ? Math.max(0, Math.min(currentTime / duration, 1)) * 100 : 0}%`,
    );
    this.time.textContent = `${formatTime(currentTime)} / ${formatTime(duration)}`;
    this.skipBackward.disabled = this.skipForward.disabled = !this.allowSeeking || duration <= 0;
  }

  #renderState() {
    const remaining = this.remainingPlays;
    if (this.remaining) {
      this.remaining.textContent =
        remaining === null
          ? ''
          : remaining === 0
            ? this.sessionActive
              ? 'Final play'
              : 'No plays left'
            : `${remaining} left`;
      this.remaining.classList.toggle(
        'text-danger',
        this.sessionActive ? remaining === 0 : remaining === 1,
      );
    }
    const exhausted = remaining === 0 && !this.sessionActive;
    const playing = !this.media.paused && !this.media.ended;
    const label = playing ? 'Pause' : 'Play';
    const mutedPlayback = !playing && this.#playbackBlockedByMute();
    const locked = exhausted || mutedPlayback || (playing && !this.allowPause);
    this.playButton.dataset.icon = this.loading ? 'loading' : playing ? 'pause' : 'play';
    this.playButton.setAttribute('aria-label', label);
    this.playButton.setAttribute('aria-busy', String(this.loading));
    const warn = !this.allowPause && !locked;
    this.playButton.classList.toggle('btn-warning', warn);
    this.playButton.classList.toggle('btn-outline-secondary', !warn);
    this.#setLockedControl(
      this.playLock,
      this.playButton,
      this.playTooltip,
      locked,
      exhausted ? 'No plays left' : mutedPlayback ? MUTED_PLAYBACK_MESSAGE : 'Pausing disabled.',
      label,
    );
    this.playTooltip.hidden = exhausted;
    this.#setLockedControl(
      this.seekLock,
      this.seek,
      this.seekTooltip,
      !this.allowSeeking,
      'Seeking disabled.',
      'Seek',
    );
    this.skipBackward.hidden = this.skipForward.hidden = !this.allowSeeking;
    const muted = this.media.muted || this.media.volume === 0;
    this.muteButton.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    this.muteButton.dataset.icon = muted ? 'muted' : 'volume';
    this.#renderVolume();
    this.#renderProgress();
    const notice =
      this.allowPause || exhausted ? '' : 'Pausing disabled; plays through once started.';
    this.playbackNotice.textContent = notice;
    this.playbackNotice.hidden = !notice;
  }

  #renderVolume() {
    const volume = this.testSoundPlaying ? this.testSoundVolume : this.media.volume;
    this.volume.disabled = this.testSoundPlaying;
    this.volume.dataset.muted = String(
      volume === 0 || (!this.testSoundPlaying && this.media.muted),
    );
    this.volume.value = String(volume);
    this.volume.style.setProperty('--pl-audio-player-volume', `${volume * 100}%`);
  }

  #playbackBlockedByMute() {
    if (this.sessionActive && !this.allowPause) return false;
    return this.maxPlays !== null && (this.media.muted || this.media.volume === 0);
  }

  #togglePlayback() {
    if (!this.media.paused) {
      this.media.pause();
      return;
    }
    this.media.play().catch((error: unknown) => {
      if (
        this.destroyed ||
        (error instanceof this.view.DOMException && error.name === 'AbortError')
      ) {
        return;
      }
      if (this.media.error) {
        this.#onError();
        return;
      }
      this.#setLoading(false);
      this.#setStatus('Could not start playback.');
      this.#renderState();
    });
  }

  #seekTo(time: number) {
    const duration = this.media.duration;
    if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return;
    this.media.currentTime = Math.max(0, Math.min(time, duration));
    this.#renderProgress();
  }

  async #playTestSound() {
    if (this.testSoundPlaying) return;
    this.testSoundPlaying = true;
    this.testSoundVolume = 0;
    this.#renderVolume();
    this.muteControl.classList.toggle(
      'pl-audio-player-muted-test',
      this.media.muted || this.media.volume === 0,
    );
    this.testSoundButton!.disabled = true;
    this.testSoundButton!.classList.add('btn-primary');
    this.seekLock.dataset.testSoundPlaying = 'true';
    let oscillator: OscillatorNode | null = null;
    let gain: GainNode | null = null;
    try {
      if (!this.runtime.audioContext || this.runtime.audioContext.state === 'closed') {
        this.runtime.audioContext = new this.view.AudioContext();
      }
      const context = this.runtime.audioContext;
      if (context.state === 'suspended') await context.resume();
      if (this.destroyed) return;
      oscillator = context.createOscillator();
      gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = 440;
      oscillator.connect(gain);
      gain.connect(context.destination);
      const volume = this.media.muted ? 0 : this.media.volume;
      const start = context.currentTime + TEST_TONE_PADDING;
      for (const [index, level] of TEST_TONE_LEVELS.entries()) {
        const begin = start + index * (TEST_TONE_DURATION + TEST_TONE_GAP);
        const end = begin + TEST_TONE_DURATION;
        gain.gain.setValueAtTime(0, begin);
        gain.gain.linearRampToValueAtTime(level * volume, begin + 0.015);
        gain.gain.setValueAtTime(level * volume, end - 0.03);
        gain.gain.linearRampToValueAtTime(0, end);
      }
      const tone = oscillator;
      const toneGain = gain;
      oscillator.onended = () => {
        tone.disconnect();
        toneGain.disconnect();
        this.testOscillator = null;
        this.#resetTestSound();
      };
      oscillator.start(start);
      oscillator.stop(
        start +
          TEST_TONE_LEVELS.length * TEST_TONE_DURATION +
          (TEST_TONE_LEVELS.length - 1) * TEST_TONE_GAP +
          TEST_TONE_PADDING,
      );
      this.testOscillator = oscillator;
      const animate = () => {
        const elapsed = context.currentTime - start;
        const index = Math.floor(elapsed / (TEST_TONE_DURATION + TEST_TONE_GAP));
        const active =
          index >= 0 &&
          index < TEST_TONE_LEVELS.length &&
          elapsed % (TEST_TONE_DURATION + TEST_TONE_GAP) < TEST_TONE_DURATION;
        this.testSoundVolume = active ? TEST_TONE_LEVELS[index] * volume : 0;
        this.#renderVolume();
        this.testSoundDots.forEach((dot, dotIndex) =>
          dot.classList.toggle('active', active && dotIndex === index),
        );
        this.testSoundAnimationFrame = this.view.requestAnimationFrame(animate);
      };
      animate();
    } catch (error) {
      oscillator?.disconnect();
      gain?.disconnect();
      this.#resetTestSound();
      this.testSoundControl!.hidden = true;
      console.error('pl-audio-player could not play the test sound.', error);
    }
  }

  #resetTestSound() {
    if (this.testSoundAnimationFrame !== null) {
      this.view.cancelAnimationFrame(this.testSoundAnimationFrame);
    }
    this.testSoundAnimationFrame = null;
    this.testSoundPlaying = false;
    this.testSoundVolume = 0;
    this.muteControl.classList.remove('pl-audio-player-muted-test');
    if (this.testSoundButton) {
      this.testSoundButton.disabled = false;
      this.testSoundButton.classList.remove('btn-primary');
    }
    delete this.seekLock.dataset.testSoundPlaying;
    this.testSoundDots.forEach((dot) => dot.classList.remove('active'));
    this.#renderVolume();
  }

  #toggleMuted() {
    const unmute = this.media.muted || this.media.volume === 0;
    if (unmute && this.media.volume === 0) this.media.volume = this.lastAudibleVolume;
    this.media.muted = !unmute;
  }

  #onVolumeInput() {
    const volume = Number(this.volume.value);
    if (!isVolume(volume)) return;
    this.media.volume = volume;
    this.media.muted = volume === 0;
  }

  #denyPlayback(message = '') {
    this.internalPause = true;
    this.media.pause();
    this.#setStatus(message);
    this.#renderState();
  }

  #onPlay() {
    this.#syncPersistedPlays();
    if (!this.sessionActive && this.remainingPlays === 0) {
      this.#denyPlayback();
      return;
    }
    if (this.#playbackBlockedByMute()) {
      this.#denyPlayback(MUTED_PLAYBACK_MESSAGE);
      return;
    }
    if (!this.runtime.requestPlayback(this)) {
      this.#denyPlayback('Another audio player is playing and cannot be interrupted.');
      return;
    }
    this.#setLoading(true);
    this.#renderState();
  }

  #onPlaying() {
    this.#setLoading(false);
    if (!this.sessionActive) {
      this.#syncPersistedPlays();
      if (this.remainingPlays === 0) {
        this.#denyPlayback();
        return;
      }
      this.playsUsed += 1;
      this.sessionActive = true;
      this.#persist();
    }
    this.#setUnloadDirty(true);
    this.#setStatus('');
    this.#renderState();
  }

  #onPause() {
    this.#setLoading(false);
    if (this.internalPause) {
      this.internalPause = false;
    } else if (!this.media.ended && this.sessionActive && !this.allowPause) {
      this.#setStatus('Pausing disabled.');
      this.media.play().catch(() => {});
    }
    this.#renderState();
  }

  #onEnded() {
    this.#setLoading(false);
    this.sessionActive = false;
    this.#setUnloadDirty(false);
    this.lastAllowedTime = 0;
    this.#setStatus('');
    this.#renderState();
  }

  #onTimeUpdate() {
    if (!this.media.seeking) this.lastAllowedTime = this.media.currentTime;
    this.#renderProgress();
  }

  #onSeeking() {
    if (this.allowSeeking || Math.abs(this.media.currentTime - this.lastAllowedTime) < 0.25) return;
    this.media.currentTime = this.lastAllowedTime;
    this.#setStatus('Seeking disabled.');
    this.#renderProgress();
  }

  #onVolumeChange() {
    if (
      this.media.volume === this.lastAppliedVolume &&
      this.media.muted === this.lastAppliedMuted
    ) {
      return;
    }
    if (this.media.volume === this.lastAppliedVolume) {
      // Muting is local to this player; only volume is shared.
      this.lastAppliedMuted = this.media.muted;
      this.#renderState();
      return;
    }
    this.lastAppliedVolume = this.media.volume;
    this.lastAppliedMuted = this.media.muted;
    this.runtime.updateVolume(this.media.volume);
  }

  #onError() {
    this.#setLoading(false);
    this.#setStatus(
      !this.options.tracking
        ? 'Audio preview unavailable. Download the file to open it.'
        : this.sessionActive
          ? 'Audio stopped unexpectedly.'
          : 'Audio failed to load; your play count was not affected.',
    );
    this.#renderState();
  }
}
