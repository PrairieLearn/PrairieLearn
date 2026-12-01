import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';

import { JSDOM } from 'jsdom';
import Mustache from 'mustache';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const jquerySource = readFileSync(require.resolve('jquery'), 'utf8');
const elementUrl = new URL('../../elements/pl-audio-player/', import.meta.url);
const controllerSource = readFileSync(new URL('pl-audio-player.js', elementUrl), 'utf8');
const template = readFileSync(new URL('pl-audio-player.mustache', elementUrl), 'utf8');
const windows: JSDOM[] = [];

const defaultConfig = {
  allowPause: true,
  allowSeeking: false,
  externalAudio: false,
  maxPlays: 2 as number | null,
  playerName: 'prompt',
  variantId: '99',
};

function createPlayer({
  config = {},
  duration = 10,
  playsUsed = 0,
  storage = {},
  storageUnavailable = false,
  dom: existingDom,
}: {
  config?: Partial<typeof defaultConfig>;
  duration?: number;
  playsUsed?: number;
  storage?: Record<string, string>;
  storageUnavailable?: boolean;
  dom?: JSDOM;
} = {}) {
  const resolvedConfig = { ...defaultConfig, ...config };
  const markup = Mustache.render(template, {
    config_json: JSON.stringify(resolvedConfig),
    dom_id: resolvedConfig.playerName,
    limited_playback: resolvedConfig.maxPlays !== null,
    playback_count_name: `_pl_audio_player_plays_${resolvedConfig.playerName}`,
    plays_used: playsUsed,
    src: '/clip.wav',
  });
  const dom =
    existingDom ??
    new JSDOM('', {
      url: 'https://prairielearn.test/question',
      runScripts: 'outside-only',
    });
  if (!existingDom) windows.push(dom);
  const { document } = dom.window;
  document.body.insertAdjacentHTML('beforeend', markup);
  const container = document.body.lastElementChild!;
  const media = container.querySelector('audio')!;
  const controls = container.querySelector<HTMLElement>('.pl-audio-player-controls')!;
  const placeholder = container.querySelector<HTMLElement>('.pl-audio-player-placeholder')!;
  const playButton = container.querySelector<HTMLButtonElement>('.pl-audio-player-play')!;
  const count = container.querySelector<HTMLInputElement>('.pl-audio-player-playback-count')!;
  const state = { paused: true, ended: false };
  Object.defineProperties(media, {
    paused: { get: () => state.paused },
    ended: { get: () => state.ended },
    duration: { value: duration, configurable: true },
  });
  const dispatch = (name: string) => media.dispatchEvent(new dom.window.Event(name));
  const play = vi.fn(async () => {
    state.paused = false;
    state.ended = false;
    dispatch('play');
  });
  media.play = play;
  media.pause = vi.fn(() => {
    state.paused = true;
    dispatch('pause');
  });
  if (!existingDom && storageUnavailable) {
    Object.defineProperty(dom.window, 'localStorage', {
      get() {
        throw new Error('Storage unavailable');
      },
    });
  } else if (!existingDom) {
    Object.defineProperty(dom.window, 'localStorage', {
      value: {
        getItem: (key: string) => storage[key] ?? null,
        setItem: (key: string, value: string) => {
          storage[key] = value;
        },
      },
    });
  }

  return {
    dom,
    container,
    media,
    controls,
    placeholder,
    playButton,
    play,
    count,
    dispatch,
    async initialize() {
      const context = dom.getInternalVMContext();
      runInContext(jquerySource, context);
      runInContext(controllerSource, context);
      await new Promise<void>((resolve) => {
        document.addEventListener('audio-player-ready', () => resolve(), { once: true });
        runInContext(
          "jQuery(() => document.dispatchEvent(new Event('audio-player-ready')));",
          context,
        );
      });
    },
    start() {
      playButton.click();
      if (!state.paused) dispatch('playing');
    },
    finish() {
      state.paused = true;
      state.ended = true;
      dispatch('ended');
    },
  };
}

function mockTestSound(dom: JSDOM) {
  const oscillator = {
    frequency: { value: 0 },
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const gain = {
    gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const audioContext = {
    currentTime: 10,
    state: 'running',
    destination: {},
    createOscillator: () => oscillator,
    createGain: () => gain,
    resume: vi.fn(async () => {}),
  };
  function MockAudioContext() {
    return audioContext;
  }
  Object.defineProperty(dom.window, 'AudioContext', { value: MockAudioContext });
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  dom.window.requestAnimationFrame = vi.fn((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  dom.window.cancelAnimationFrame = vi.fn((id) => {
    frames.delete(id);
  });
  return {
    oscillator,
    audioContext,
    frames,
    advanceTo(time: number) {
      audioContext.currentTime = time;
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
  };
}

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
  vi.restoreAllMocks();
});

describe('pl-audio-player', () => {
  it('jumps five seconds and clamps to the recording boundaries without starting playback', async () => {
    const player = createPlayer({ config: { allowSeeking: true } });
    const backward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-backward',
    )!;
    const forward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-forward',
    )!;
    const seek = player.container.querySelector<HTMLInputElement>('.pl-audio-player-seek')!;
    const time = player.container.querySelector('.pl-audio-player-time')!;
    expect(backward.hidden).toBe(true);
    expect(forward.hidden).toBe(true);
    await player.initialize();
    expect(backward.hidden).toBe(false);
    expect(forward.hidden).toBe(false);

    forward.click();
    expect(player.media.currentTime).toBe(5);
    expect(seek.value).toBe('5');
    expect(time.textContent).toBe('0:05 / 0:10');
    backward.click();
    backward.click();
    expect(player.media.currentTime).toBe(0);

    seek.value = '8';
    seek.dispatchEvent(new player.dom.window.Event('input'));
    expect(player.media.currentTime).toBe(8);
    expect(time.textContent).toBe('0:08 / 0:10');
    forward.click();
    expect(player.media.currentTime).toBe(10);
    expect(seek.value).toBe('10');
    expect(time.textContent).toBe('0:10 / 0:10');
    expect(player.media.paused).toBe(true);
    expect(player.play).not.toHaveBeenCalled();
    expect(player.count.value).toBe('0');
  });

  it('preserves playback and the final session budget when jumping', async () => {
    const player = createPlayer({ config: { allowSeeking: true, maxPlays: 1 } });
    await player.initialize();
    const backward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-backward',
    )!;
    const forward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-forward',
    )!;
    player.start();
    forward.click();
    expect(player.media.currentTime).toBe(5);
    backward.click();
    expect(player.media.currentTime).toBe(0);
    expect(player.media.paused).toBe(false);
    expect(player.count.value).toBe('1');
    player.playButton.click();
    forward.click();
    expect(player.media.currentTime).toBe(5);
    expect(player.media.paused).toBe(true);
    expect(player.count.value).toBe('1');
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it.each([Number.NaN, Infinity, 0])(
    'waits for a finite, positive duration before allowing jumps: %s',
    async (duration) => {
      const player = createPlayer({ config: { allowSeeking: true }, duration });
      await player.initialize();
      const backward = player.container.querySelector<HTMLButtonElement>(
        '.pl-audio-player-skip-backward',
      )!;
      const forward = player.container.querySelector<HTMLButtonElement>(
        '.pl-audio-player-skip-forward',
      )!;
      expect(backward.disabled).toBe(true);
      expect(forward.disabled).toBe(true);
      forward.click();
      expect(player.media.currentTime).toBe(0);
      Object.defineProperty(player.media, 'duration', { value: 20 });
      player.dispatch('loadedmetadata');
      expect(backward.disabled).toBe(false);
      expect(forward.disabled).toBe(false);
      forward.click();
      expect(player.media.currentTime).toBe(5);
    },
  );

  it.each([true, false])(
    'synchronizes test dots with tones and restores seeking permissions: %s',
    async (allowSeeking) => {
      const player = createPlayer({ config: { allowSeeking } });
      const sound = mockTestSound(player.dom);
      await player.initialize();
      const testSound = player.container.querySelector<HTMLButtonElement>(
        '.pl-audio-player-test-sound',
      )!;
      const seekLock = player.container.querySelector<HTMLElement>('.pl-audio-player-seek-lock')!;
      const seek = player.container.querySelector<HTMLInputElement>('.pl-audio-player-seek')!;
      const dots = [...player.container.querySelectorAll('.pl-audio-player-test-sound-dot')];
      const activeDots = () => dots.map((dot) => dot.classList.contains('active'));
      player.media.muted = true;

      testSound.click();
      expect(testSound.disabled).toBe(true);
      expect(testSound.classList.contains('btn-primary')).toBe(true);
      expect(testSound.classList.contains('btn-outline-secondary')).toBe(false);
      expect(seekLock.dataset.testSoundPlaying).toBe('true');
      expect(activeDots()).toEqual([false, false, false]);
      expect(sound.oscillator.start).toHaveBeenCalledWith(10.3);
      expect(sound.oscillator.stop).toHaveBeenCalledWith(expect.closeTo(11.36));
      for (const [time, active] of [
        [10.29, [false, false, false]],
        [10.4, [true, false, false]],
        [10.52, [false, false, false]],
        [10.6, [false, true, false]],
        [10.8, [false, false, false]],
        [10.9, [false, false, true]],
        [11.07, [false, false, false]],
        [11.35, [false, false, false]],
      ] as const) {
        sound.advanceTo(time);
        expect(activeDots()).toEqual(active);
      }
      expect(seekLock.dataset.testSoundPlaying).toBe('true');
      expect(testSound.disabled).toBe(true);
      player.media.currentTime = 5;
      player.dispatch('timeupdate');
      sound.oscillator.onended!();

      expect(testSound.disabled).toBe(false);
      expect(testSound.classList.contains('btn-primary')).toBe(false);
      expect(testSound.classList.contains('btn-outline-secondary')).toBe(true);
      expect(seekLock.dataset.testSoundPlaying).toBeUndefined();
      expect(seek.disabled).toBe(!allowSeeking);
      expect(seek.value).toBe('5');
      expect(sound.frames.size).toBe(0);
      expect(player.count.value).toBe('0');

      testSound.click();
      expect(activeDots()).toEqual([false, false, false]);
      sound.advanceTo(11.75);
      expect(activeDots()).toEqual([true, false, false]);
      expect(sound.oscillator.start).toHaveBeenCalledTimes(2);
      sound.oscillator.onended!();
      expect(activeDots()).toEqual([false, false, false]);
      expect(sound.frames.size).toBe(0);
      player.media.muted = false;
      player.dispatch('volumechange');
      player.start();
      expect(player.media.paused).toBe(false);
      expect(player.count.value).toBe('1');
    },
  );

  it('restores the seek bar when the test sound fails to start', async () => {
    const player = createPlayer({ config: { allowSeeking: true } });
    const sound = mockTestSound(player.dom);
    const failure = new Error('Audio output unavailable');
    sound.oscillator.start.mockImplementation(() => {
      throw failure;
    });
    const error = vi.spyOn(player.dom.window.console, 'error').mockImplementation(() => {});
    await player.initialize();
    player.container.querySelector<HTMLButtonElement>('.pl-audio-player-test-sound')!.click();

    expect(error).toHaveBeenCalledWith('pl-audio-player could not play the test sound.', failure);
    expect(
      player.container
        .querySelector('.pl-audio-player-seek-lock')!
        .hasAttribute('data-test-sound-playing'),
    ).toBe(false);
    expect(
      player.container.querySelector<HTMLInputElement>('.pl-audio-player-seek')!.disabled,
    ).toBe(false);
    expect(
      player.container.querySelectorAll('.pl-audio-player-test-sound-dot.active'),
    ).toHaveLength(0);
    expect(sound.frames.size).toBe(0);
    expect(sound.oscillator.disconnect).toHaveBeenCalled();
    expect(player.count.value).toBe('0');
  });

  it.each([true, false])(
    'coordinates playback when the active player allows pausing: %s',
    async (allowPause) => {
      const first = createPlayer({ config: { allowPause } });
      const second = createPlayer({ dom: first.dom, config: { playerName: 'second' } });
      await first.initialize();
      first.start();
      second.start();
      expect(first.media.paused).toBe(allowPause);
      expect(second.media.paused).toBe(!allowPause);
      expect(second.count.value).toBe(allowPause ? '1' : '0');
      if (allowPause) first.start();
      expect(second.media.paused).toBe(true);
      expect(first.count.value).toBe('1');
      expect(second.container.querySelector('.pl-audio-player-status')!.textContent).toBe(
        allowPause ? '' : 'Another audio player is playing and cannot be interrupted.',
      );
    },
  );

  it('allows muting and restores zero volume while keeping mute state local', async () => {
    const storage = {
      'pl-audio-player:volume:v1': '{"volume":0,"lastAudibleVolume":0.4}',
    };
    const first = createPlayer({ storage });
    const second = createPlayer({ dom: first.dom, config: { playerName: 'second' } });
    await first.initialize();
    expect(first.media.volume).toBe(0);
    expect(second.media.volume).toBe(0);
    expect(first.playButton.disabled).toBe(true);
    expect(second.playButton.disabled).toBe(true);
    const mute = first.container.querySelector<HTMLButtonElement>('.pl-audio-player-mute')!;
    mute.click();
    first.dispatch('volumechange');
    expect(first.media.volume).toBe(0.4);
    expect(first.media.muted).toBe(false);
    expect(second.media.volume).toBe(0.4);
    expect(first.playButton.disabled).toBe(false);
    expect(second.playButton.disabled).toBe(false);
    mute.click();
    first.dispatch('volumechange');
    expect(first.media.muted).toBe(true);
    expect(second.media.muted).toBe(false);
    expect(first.playButton.disabled).toBe(true);
    expect(second.playButton.disabled).toBe(false);
    const volume = second.container.querySelector<HTMLInputElement>('.pl-audio-player-volume')!;
    expect(volume.min).toBe('0');
    volume.value = '0';
    volume.dispatchEvent(new second.dom.window.Event('input'));
    second.dispatch('volumechange');
    expect(second.media.volume).toBe(0);
    expect(first.media.volume).toBe(0);
    expect(first.playButton.disabled).toBe(true);
    expect(second.playButton.disabled).toBe(true);
    expect(JSON.parse(storage['pl-audio-player:volume:v1'])).toEqual({
      volume: 0,
      lastAudibleVolume: 0.4,
    });
    const restored = createPlayer({ storage });
    await restored.initialize();
    expect(restored.media.volume).toBe(0);
    expect(restored.media.muted).toBe(false);
    expect(restored.playButton.disabled).toBe(true);
  });

  it.each([
    { muted: true, volume: 1 },
    { muted: false, volume: 0 },
  ])('blocks silent playback for limited players: %j', async ({ muted, volume }) => {
    const player = createPlayer();
    const play = vi.spyOn(player.media, 'play');
    player.media.muted = muted;
    player.media.volume = volume;
    await player.initialize();

    expect(player.playButton.disabled).toBe(true);
    player.start();
    expect(play).not.toHaveBeenCalled();
    const playLock = player.container.querySelector<HTMLElement>('.pl-audio-player-play-lock')!;
    playLock.click();
    expect(playLock.dataset.showTooltip).toBe('true');
    expect(player.container.querySelector('.pl-audio-player-play-tooltip')!.textContent).toBe(
      'Unmute or increase the volume to play.',
    );
    await player.media.play();
    expect(player.media.paused).toBe(true);
    expect(player.count.value).toBe('0');

    player.media.muted = false;
    player.media.volume = 0.5;
    player.dispatch('volumechange');
    expect(player.playButton.disabled).toBe(false);
    player.start();
    expect(player.media.paused).toBe(false);
    expect(player.count.value).toBe('1');
  });

  it('allows unlimited playback while muted and at zero volume', async () => {
    const player = createPlayer({ config: { maxPlays: null } });
    player.media.muted = true;
    player.media.volume = 0;
    await player.initialize();

    expect(player.playButton.disabled).toBe(false);
    player.start();
    expect(player.media.paused).toBe(false);
    expect(player.count.value).toBe('1');
  });

  it('allows pausing while muted and requires audible volume to resume the final session', async () => {
    const player = createPlayer({ config: { maxPlays: 1 } });
    await player.initialize();
    player.start();
    player.media.muted = true;
    player.dispatch('volumechange');
    expect(player.media.paused).toBe(false);
    expect(player.playButton.disabled).toBe(false);
    player.playButton.click();
    expect(player.media.paused).toBe(true);
    expect(player.playButton.disabled).toBe(true);

    player.media.muted = false;
    player.dispatch('volumechange');
    expect(player.playButton.disabled).toBe(false);
    player.start();
    expect(player.media.paused).toBe(false);
    expect(player.count.value).toBe('1');
  });

  it('shows remaining plays for limited players and omits the count for unlimited players', async () => {
    const limited = createPlayer();
    await limited.initialize();
    const remaining = limited.container.querySelector('.pl-audio-player-remaining')!;
    expect(remaining.textContent).toBe('2 plays left.');
    limited.start();
    expect(remaining.textContent).toBe('1 play left.');
    limited.finish();
    limited.start();
    expect(remaining.textContent).toBe('No plays left.');
    const unlimited = createPlayer({ config: { maxPlays: null } });
    await unlimited.initialize();
    expect(unlimited.container.querySelector('.pl-audio-player-remaining')).toBeNull();
  });

  it('shows a placeholder until restricted controls initialize successfully', async () => {
    const player = createPlayer();
    expect(player.media.controls).toBe(false);
    expect(player.media.hidden).toBe(true);
    expect(player.controls.hidden).toBe(true);
    expect(player.placeholder.hidden).toBe(false);
    expect(player.placeholder.textContent).toContain('Loading audio player...');

    await player.initialize();

    expect(player.media.hidden).toBe(true);
    expect(player.media.controls).toBe(false);
    expect(player.controls.hidden).toBe(false);
    expect(player.placeholder.hidden).toBe(true);
  });

  it.each(['configuration', 'setup'])(
    'keeps playback unavailable after failed %s',
    async (failure) => {
      const player = createPlayer();
      const error = vi.spyOn(player.dom.window.console, 'error').mockImplementation(() => {});
      if (failure === 'configuration') {
        player.dom.window.document
          .querySelector('[data-pl-audio-player-config]')!
          .setAttribute('data-pl-audio-player-config', '{');
      } else {
        vi.spyOn(player.media, 'addEventListener').mockImplementation(() => {
          throw new Error('Setup failed');
        });
      }

      await player.initialize();

      expect(error).toHaveBeenCalled();
      expect(player.media.controls).toBe(false);
      expect(player.media.hidden).toBe(true);
      expect(player.controls.hidden).toBe(true);
      expect(player.placeholder.hidden).toBe(false);
      expect(player.placeholder.textContent).toBe(
        'Audio player failed to load. Reload the page to try again.',
      );
    },
  );

  it('consumes plays only on playback, preserves pause/resume, and prevents a third session', async () => {
    const player = createPlayer();
    await player.initialize();
    player.playButton.click();
    player.dispatch('error');
    expect(player.count.value).toBe('0');
    player.dispatch('playing');
    expect(player.count.value).toBe('1');
    expect(player.count.hasAttribute('data-skip-unload-check')).toBe(false);
    player.playButton.click();
    player.start();
    expect(player.count.value).toBe('1');
    player.finish();
    expect(player.count.hasAttribute('data-skip-unload-check')).toBe(true);
    player.start();
    expect(player.count.value).toBe('2');
    player.finish();
    expect(player.playButton.disabled).toBe(true);
    await player.media.play();
    player.dispatch('playing');
    expect(player.media.paused).toBe(true);
    expect(player.count.value).toBe('2');
  });

  it('restores the same budget after navigation or in a new tab, with independent variants and players', async () => {
    const storage = {};
    const first = createPlayer({ storage });
    await first.initialize();
    first.start();
    first.finish();
    for (const config of [{}, { variantId: '100' }, { playerName: 'other' }]) {
      const next = createPlayer({ storage, config });
      await next.initialize();
      expect(next.count.value).toBe(Object.keys(config).length === 0 ? '1' : '0');
    }
  });

  it('checks persisted usage again before playback in an already open tab', async () => {
    const storage = {};
    const first = createPlayer({ storage, config: { maxPlays: 1 } });
    const second = createPlayer({ storage, config: { maxPlays: 1 } });
    await first.initialize();
    await second.initialize();
    first.start();
    first.finish();
    second.start();
    expect(second.media.paused).toBe(true);
    expect(second.count.value).toBe('1');
    expect(second.playButton.disabled).toBe(true);
  });

  it('restores the greater submitted count and works when browser storage is blocked', async () => {
    const storage = { 'pl-audio-player:v3:99:prompt': '{"playsUsed":1}' };
    const player = createPlayer({ storage, playsUsed: 2 });
    await player.initialize();
    expect(player.playButton.disabled).toBe(true);
    expect(JSON.parse(storage['pl-audio-player:v3:99:prompt'])).toEqual({ playsUsed: 2 });
    const blocked = createPlayer({ storageUnavailable: true, playsUsed: 1 });
    await blocked.initialize();
    blocked.start();
    blocked.finish();
    expect(blocked.count.value).toBe('2');
    expect(blocked.playButton.disabled).toBe(true);
  });

  it('blocks seeking during limited playback and allows a replay from the start', async () => {
    const player = createPlayer();
    await player.initialize();
    player.start();
    player.media.currentTime = 5;
    player.dispatch('timeupdate');
    player.media.currentTime = 0;
    player.dispatch('seeking');
    expect(player.media.currentTime).toBe(5);
    expect(
      player.dom.window.document.querySelector<HTMLInputElement>('.pl-audio-player-seek')!.disabled,
    ).toBe(true);
    for (const button of player.container.querySelectorAll<HTMLButtonElement>(
      '.pl-audio-player-skip',
    )) {
      expect(button.hidden).toBe(true);
      expect(button.disabled).toBe(true);
      button.dispatchEvent(new player.dom.window.Event('click'));
      expect(player.media.currentTime).toBe(5);
    }
    player.media.currentTime = 10;
    player.dispatch('timeupdate');
    player.finish();
    expect(
      player.container
        .querySelector<HTMLInputElement>('.pl-audio-player-seek')!
        .style.getPropertyValue('--pl-audio-player-progress'),
    ).toBe('100%');
    player.media.currentTime = 0;
    player.dispatch('seeking');
    player.start();
    expect(player.count.value).toBe('2');
    expect(player.media.currentTime).toBe(0);
  });
});
