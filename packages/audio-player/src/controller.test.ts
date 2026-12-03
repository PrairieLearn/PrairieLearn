import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AudioPlayerController } from './controller.js';
import { playerMarkup } from './template.js';

import { getAudioMimeType, mountAudioPlayer } from './index.js';

const windows: JSDOM[] = [];
const controllers = new WeakMap<HTMLElement, AudioPlayerController>();

const defaultConfig = {
  allowPause: true,
  allowSeeking: false,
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
  trackPlayback = true,
  dom: existingDom,
}: {
  config?: Partial<typeof defaultConfig>;
  duration?: number;
  playsUsed?: number;
  storage?: Record<string, string>;
  storageUnavailable?: boolean;
  trackPlayback?: boolean;
  dom?: JSDOM;
} = {}) {
  const resolvedConfig = { ...defaultConfig, ...config };
  const markup = playerMarkup({
    id: resolvedConfig.playerName,
    label: 'Recording',
    limited: resolvedConfig.maxPlays !== null,
  }).toString();
  const dom =
    existingDom ??
    new JSDOM('', {
      url: 'https://prairielearn.test/question',
      runScripts: 'outside-only',
    });
  if (!existingDom) windows.push(dom);
  const { document } = dom.window;
  const container = document.createElement('div');
  container.innerHTML = markup;
  container.dataset.testPlayerConfig = JSON.stringify(resolvedConfig);
  container.dataset.testTrackPlayback = String(trackPlayback);
  document.body.append(container);
  const count = document.createElement('input');
  count.type = 'hidden';
  count.name = `_pl_audio_player_plays_${resolvedConfig.playerName}`;
  count.value = String(playsUsed);
  count.dataset.skipUnloadCheck = 'true';
  if (trackPlayback) container.append(count);
  const media = container.querySelector('audio')!;
  const playButton = container.querySelector<HTMLButtonElement>('.pl-audio-player-play')!;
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
    if (media.paused) {
      throw new dom.window.DOMException('Playback was interrupted by a pause.', 'AbortError');
    }
  });
  media.load = vi.fn();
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
    playButton,
    play,
    count,
    dispatch,
    async initialize() {
      for (const root of document.querySelectorAll<HTMLElement>('[data-test-player-config]')) {
        if (root.dataset.initialized) continue;
        root.dataset.initialized = 'true';
        const config: typeof defaultConfig = JSON.parse(root.dataset.testPlayerConfig!);
        controllers.set(
          root,
          new AudioPlayerController(root, {
            source: '/clip.wav',
            ...config,
            tracking:
              root.dataset.testTrackPlayback === 'true'
                ? {
                    input: root.querySelector<HTMLInputElement>('input[type="hidden"]')!,
                    storageKey: `pl-audio-player:v3:${config.variantId}:${config.playerName}`,
                  }
                : undefined,
          }),
        );
      }
    },
    start() {
      playButton.click();
      if (!state.paused) dispatch('playing');
    },
    destroy() {
      controllers.get(container)!.destroy();
    },
    finish() {
      state.paused = true;
      state.ended = true;
      dispatch('ended');
    },
  };
}

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
  vi.restoreAllMocks();
});

describe('audio player', () => {
  it('coordinates untracked previews with prompts and unregisters destroyed prompts', async () => {
    const storage: Record<string, string> = {};
    const prompt = createPlayer({ storage, config: { allowPause: false } });
    const preview = createPlayer({
      dom: prompt.dom,
      config: { playerName: 'upload', maxPlays: null, allowSeeking: true },
      trackPlayback: false,
    });
    await prompt.initialize();
    prompt.start();
    preview.start();
    await Promise.resolve();
    expect(prompt.media.paused).toBe(false);
    expect(preview.media.paused).toBe(true);
    prompt.destroy();
    preview.start();
    expect(preview.media.paused).toBe(false);
    preview.finish();
    preview.start();
    expect(preview.media.paused).toBe(false);
    expect(preview.container.querySelector('input[type="hidden"]')).toBeNull();
    expect(Object.keys(storage)).toEqual(['pl-audio-player:v3:99:prompt']);
    preview.media.volume = 0.4;
    preview.dispatch('volumechange');
    expect(prompt.media.volume).toBe(1);
  });

  it.each([
    ['recording.AAC', 'audio/aac'],
    ['recording.flac', 'audio/flac'],
    ['recording.m4a', 'audio/mp4'],
    ['recording.MP3', 'audio/mpeg'],
    ['recording.oga', 'audio/ogg'],
    ['recording.ogg', 'audio/ogg'],
    ['recording.wav', 'audio/wav'],
    ['recording.mp4', undefined],
    ['recording', undefined],
  ])('recognizes %s for upload previews', (filename, mimeType) => {
    expect(getAudioMimeType(filename)).toBe(mimeType);
  });

  it('mounts untracked previews with escaped labels and unique accessible IDs', () => {
    const dom = new JSDOM('', { url: 'https://prairielearn.test' });
    windows.push(dom);
    const { document } = dom.window;
    vi.spyOn(dom.window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(dom.window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const roots = [document.createElement('div'), document.createElement('div')];
    for (const root of roots) {
      document.body.append(root);
      mountAudioPlayer(root, { source: '/clip.wav', label: '<img src=x onerror=alert(1)>.wav' });
      expect(root.querySelector('img')).toBeNull();
      expect(root.querySelector('p')!.textContent).toBe('<img src=x onerror=alert(1)>.wav');
      expect(root.querySelector('input[type="hidden"]')).toBeNull();
      expect(root.querySelector<HTMLInputElement>('[aria-label="Seek"]')!.disabled).toBe(false);
      const media = root.querySelector('audio')!;
      expect(
        document.getElementById(media.getAttribute('aria-labelledby')!)!.textContent,
      ).toContain('.wav');
      media.dispatchEvent(new dom.window.Event('error'));
      expect(root.textContent).toContain(
        'Audio preview unavailable. Download the file to open it.',
      );
    }
    const ids = [...document.querySelectorAll('[id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(dom.window.localStorage.length).toBe(0);
  });

  it('releases Blob URLs and stops detached players without disposing moved players', async () => {
    const dom = new JSDOM('', { url: 'https://prairielearn.test' });
    windows.push(dom);
    const { document } = dom.window;
    const pause = vi
      .spyOn(dom.window.HTMLMediaElement.prototype, 'pause')
      .mockImplementation(() => {});
    vi.spyOn(dom.window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const revoke = vi.fn();
    Object.defineProperties(dom.window.URL, {
      createObjectURL: { value: vi.fn(() => 'blob:test-audio') },
      revokeObjectURL: { value: revoke },
    });
    const root = document.createElement('div');
    document.body.append(root);
    const handle = mountAudioPlayer(root, { source: new dom.window.Blob(['audio']) });
    const destination = document.createElement('div');
    document.body.append(destination);
    destination.append(root);
    await Promise.resolve();
    expect(revoke).not.toHaveBeenCalled();
    handle.pause();
    expect(pause).toHaveBeenCalledOnce();
    root.remove();
    await Promise.resolve();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:test-audio');
    expect(root.querySelector('audio')!.hasAttribute('src')).toBe(false);
    handle.destroy();
    expect(revoke).toHaveBeenCalledOnce();
  });

  it('jumps five seconds and clamps to the recording boundaries without starting playback', async () => {
    const player = createPlayer({ config: { allowSeeking: true }, duration: Number.NaN });
    await player.initialize();
    const backward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-backward',
    )!;
    const forward = player.container.querySelector<HTMLButtonElement>(
      '.pl-audio-player-skip-forward',
    )!;

    expect(forward.disabled).toBe(true);
    Object.defineProperty(player.media, 'duration', { value: 10 });
    player.dispatch('loadedmetadata');
    expect(forward.disabled).toBe(false);
    forward.click();
    expect(player.media.currentTime).toBe(5);
    backward.click();
    backward.click();
    expect(player.media.currentTime).toBe(0);
    player.media.currentTime = 8;
    forward.click();
    expect(player.media.currentTime).toBe(10);
    expect(player.play).not.toHaveBeenCalled();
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
      await Promise.resolve();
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

  it('keeps another recording playing when playback fails', async () => {
    const first = createPlayer();
    const second = createPlayer({ dom: first.dom, config: { playerName: 'second' } });
    Object.defineProperty(second.media, 'error', { value: { code: 4 } });
    await first.initialize();
    expect(second.playButton.getAttribute('aria-busy')).toBe('false');
    expect(second.container.querySelector('.pl-audio-player-status')!.textContent).toBe(
      'Audio failed to load; your play count was not affected.',
    );
    first.start();
    second.play.mockRejectedValueOnce(
      new second.dom.window.DOMException('Audio failed to load.', 'NotSupportedError'),
    );

    second.playButton.click();
    await Promise.resolve();

    expect(first.media.paused).toBe(false);
    expect(first.count.value).toBe('1');
    expect(second.count.value).toBe('0');
    expect(second.container.querySelector('.pl-audio-player-status')!.textContent).toBe(
      'Audio failed to load; your play count was not affected.',
    );
  });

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

  it('blocks silent playback for limited players', async () => {
    const player = createPlayer();
    const play = vi.spyOn(player.media, 'play');
    player.media.muted = true;
    await player.initialize();

    expect(player.playButton.disabled).toBe(true);
    player.start();
    expect(play).not.toHaveBeenCalled();
    await expect(player.media.play()).rejects.toThrow('Playback was interrupted by a pause.');
    expect(player.media.paused).toBe(true);
    expect(player.count.value).toBe('0');

    player.media.muted = false;
    player.dispatch('volumechange');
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
    expect(player.playButton.disabled).toBe(false);
    player.playButton.click();
    expect(player.media.paused).toBe(true);
    expect(player.playButton.disabled).toBe(true);

    player.media.muted = false;
    player.dispatch('volumechange');
    player.start();
    expect(player.media.paused).toBe(false);
    expect(player.count.value).toBe('1');
  });

  it('resumes an unpausable session while muted without spending another play', async () => {
    const player = createPlayer({ config: { allowPause: false } });
    await player.initialize();
    player.start();
    player.media.muted = true;
    player.dispatch('volumechange');

    player.media.pause();

    expect(player.media.paused).toBe(false);
    player.dispatch('playing');
    expect(player.count.value).toBe('1');
    expect(player.playButton.disabled).toBe(true);

    player.finish();
    await expect(player.media.play()).rejects.toThrow('Playback was interrupted by a pause.');
    expect(player.media.paused).toBe(true);
    expect(player.count.value).toBe('1');
  });

  it('reports playback failures that are not caused by an interrupted play request', async () => {
    const player = createPlayer();
    await player.initialize();
    player.play.mockRejectedValueOnce(
      new player.dom.window.DOMException('Playback is not allowed.', 'NotAllowedError'),
    );

    player.playButton.click();
    await Promise.resolve();

    expect(player.container.querySelector('.pl-audio-player-status')!.textContent).toBe(
      'Could not start playback.',
    );
    expect(player.playButton.getAttribute('aria-busy')).toBe('false');
    expect(player.count.value).toBe('0');
  });

  it('consumes plays only on playback, preserves pause/resume, and prevents a third session', async () => {
    const player = createPlayer();
    await player.initialize();
    const remaining = player.container.querySelector('.pl-audio-player-remaining')!;
    expect(remaining.textContent).toBe('2 left');
    player.playButton.click();
    player.dispatch('error');
    expect(player.count.value).toBe('0');
    player.dispatch('playing');
    expect(player.count.value).toBe('1');
    expect(remaining.textContent).toBe('1 left');
    expect(player.count.hasAttribute('data-skip-unload-check')).toBe(false);
    player.playButton.click();
    player.start();
    expect(player.count.value).toBe('1');
    player.finish();
    expect(player.count.hasAttribute('data-skip-unload-check')).toBe(true);
    player.start();
    expect(player.count.value).toBe('2');
    expect(remaining.textContent).toBe('Final play');
    player.playButton.click();
    expect(remaining.textContent).toBe('Final play');
    expect(player.playButton.disabled).toBe(false);
    player.start();
    expect(player.count.value).toBe('2');
    player.finish();
    expect(remaining.textContent).toBe('No plays left');
    expect(player.playButton.disabled).toBe(true);
    await expect(player.media.play()).rejects.toThrow('Playback was interrupted by a pause.');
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
    await Promise.resolve();
    expect(second.media.paused).toBe(true);
    expect(second.count.value).toBe('1');
    expect(second.playButton.disabled).toBe(true);
    expect(second.container.querySelector('.pl-audio-player-remaining')!.textContent).toBe(
      'No plays left',
    );
    expect(second.container.querySelector('.pl-audio-player-status')!.textContent).toBe('');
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
      player.container.querySelector<HTMLInputElement>('.pl-audio-player-seek')!.disabled,
    ).toBe(true);
    player.finish();
    player.media.currentTime = 0;
    player.dispatch('seeking');
    player.start();
    expect(player.count.value).toBe('2');
    expect(player.media.currentTime).toBe(0);
  });
});
