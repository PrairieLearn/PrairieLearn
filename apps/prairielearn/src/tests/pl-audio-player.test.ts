import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInContext } from 'node:vm';

import { JSDOM } from 'jsdom';
import Mustache from 'mustache';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { withResolvers } from '@prairielearn/utils';

const require = createRequire(import.meta.url);
const jquerySource = readFileSync(require.resolve('jquery'), 'utf8');
const elementUrl = new URL('../../elements/pl-audio-player/', import.meta.url);
const controllerSource = readFileSync(new URL('pl-audio-player.js', elementUrl), 'utf8');
const template = readFileSync(new URL('pl-audio-player.mustache', elementUrl), 'utf8');
const windows: JSDOM[] = [];

const defaultConfig = {
  allowPause: true,
  allowSeeking: false,
  dynamicAudio: false,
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
    dynamic_audio: resolvedConfig.dynamicAudio,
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
    if (media.paused) {
      throw new dom.window.DOMException('Playback was interrupted by a pause.', 'AbortError');
    }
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

function mockGeneratedAudio(player: ReturnType<typeof createPlayer>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('audio'));
  const createObjectURL = vi.fn(() => 'blob:generated-audio');
  const revokeObjectURL = vi.fn();
  Object.defineProperty(player.dom.window, 'fetch', { value: fetch });
  Object.defineProperties(player.dom.window.URL, {
    createObjectURL: { value: createObjectURL },
    revokeObjectURL: { value: revokeObjectURL },
  });
  player.dom.window.cancelAnimationFrame = vi.fn();
  player.media.load = vi.fn();
  return { fetch, createObjectURL, revokeObjectURL };
}

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
  vi.restoreAllMocks();
});

describe('pl-audio-player', () => {
  it('waits for playable generated audio without spending a play', async () => {
    const player = createPlayer({
      config: { dynamicAudio: true, allowSeeking: true },
      duration: Number.NaN,
    });
    const generated = mockGeneratedAudio(player);
    const response = withResolvers<Response>();
    generated.fetch.mockReturnValueOnce(response.promise);
    await player.initialize();

    expect(player.playButton.disabled).toBe(true);
    expect(player.playButton.getAttribute('aria-busy')).toBe('true');
    expect(player.container.textContent).toContain('Preparing audio...');
    expect(player.container.querySelector('.pl-audio-player-time')!.textContent).toBe(
      '0:00 / --:--',
    );
    const seek = player.container.querySelector<HTMLInputElement>('.pl-audio-player-seek')!;
    const volume = player.container.querySelector<HTMLInputElement>('.pl-audio-player-volume')!;
    expect(seek.disabled).toBe(true);
    expect(volume.disabled).toBe(false);
    expect(player.count.value).toBe('0');

    response.resolve(new Response('audio'));
    await vi.waitFor(() => expect(generated.createObjectURL).toHaveBeenCalledOnce());
    expect(player.media.src).toBe('blob:generated-audio');
    Object.defineProperty(player.media, 'duration', { value: 10 });
    player.dispatch('loadedmetadata');
    expect(player.playButton.disabled).toBe(true);
    expect(seek.disabled).toBe(true);
    player.dispatch('canplay');
    expect(player.playButton.disabled).toBe(false);
    expect(seek.disabled).toBe(false);
    expect(player.play).not.toHaveBeenCalled();
    expect(player.count.value).toBe('0');

    player.start();
    expect(player.count.value).toBe('1');
    player.dispatch('waiting');
    expect(player.playButton.getAttribute('aria-busy')).toBe('true');
    player.dispatch('canplay');
    player.dispatch('playing');
    expect(player.playButton.getAttribute('aria-busy')).toBe('false');
    expect(player.count.value).toBe('1');
  });

  it.each(['request', 'decode'])(
    'retries a generated audio %s failure without resetting usage',
    async (failure) => {
      const player = createPlayer({ config: { dynamicAudio: true }, playsUsed: 1 });
      const generated = mockGeneratedAudio(player);
      if (failure === 'request') {
        generated.fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
      }
      await player.initialize();
      await vi.waitFor(() =>
        expect(generated.createObjectURL).toHaveBeenCalledTimes(failure === 'decode' ? 1 : 0),
      );
      if (failure === 'decode') player.dispatch('error');
      const retry = player.container.querySelector<HTMLButtonElement>('.pl-audio-player-retry')!;
      await vi.waitFor(() => expect(retry.hidden).toBe(false));
      expect(player.container.textContent).toContain('Audio could not be prepared; play not used.');
      expect(player.playButton.disabled).toBe(true);
      expect(player.playButton.getAttribute('aria-busy')).toBe('false');

      retry.click();
      expect(retry.hidden).toBe(true);
      await vi.waitFor(() => expect(player.media.getAttribute('src')).toBe('blob:generated-audio'));
      player.dispatch('canplay');
      expect(player.playButton.disabled).toBe(false);
      expect(player.count.value).toBe('1');
      expect(player.play).not.toHaveBeenCalled();
      player.start();
      expect(player.count.value).toBe('2');
      expect(generated.fetch).toHaveBeenCalledTimes(2);
      expect(generated.revokeObjectURL.mock.calls).toEqual(
        failure === 'decode' ? [['blob:generated-audio']] : [],
      );
    },
  );

  it.each([false, true])(
    'releases generated audio when removed with a pending request: %s',
    async (pending) => {
      const player = createPlayer({ config: { dynamicAudio: true } });
      const generated = mockGeneratedAudio(player);
      const response = withResolvers<Response>();
      if (pending) generated.fetch.mockReturnValueOnce(response.promise);
      await player.initialize();
      await vi.waitFor(() =>
        expect(generated.createObjectURL).toHaveBeenCalledTimes(pending ? 0 : 1),
      );

      runInContext(
        "jQuery('[data-pl-audio-player-generated-src]').remove();",
        player.dom.getInternalVMContext(),
      );
      player.container.dispatchEvent(new player.dom.window.Event('pl-audio-player:remove'));

      const [, options] = generated.fetch.mock.calls[0];
      expect(options!.signal!.aborted).toBe(true);
      expect(player.media.hasAttribute('src')).toBe(false);
      response.resolve(new Response('audio'));
      await response.promise;
      expect(generated.createObjectURL).toHaveBeenCalledTimes(pending ? 0 : 1);
      expect(generated.revokeObjectURL.mock.calls).toEqual(
        pending ? [] : [['blob:generated-audio']],
      );
    },
  );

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
