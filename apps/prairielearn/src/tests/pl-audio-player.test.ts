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
  allowMuting: false,
  allowOverlappingPlayback: false,
  allowPause: true,
  allowSeeking: false,
  externalAudio: false,
  maxPlays: 2 as number | null,
  playerName: 'prompt',
  showRemaining: true,
  variantId: '99',
};

function createPlayer({
  config = {},
  playsUsed = 0,
  storage = {},
  storageUnavailable = false,
}: {
  config?: Partial<typeof defaultConfig>;
  playsUsed?: number;
  storage?: Record<string, string>;
  storageUnavailable?: boolean;
} = {}) {
  const resolvedConfig = { ...defaultConfig, ...config };
  const dom = new JSDOM(
    Mustache.render(template, {
      config_json: JSON.stringify(resolvedConfig),
      dom_id: resolvedConfig.playerName,
      limited_playback: resolvedConfig.maxPlays !== null,
      playback_count_name: `_pl_audio_player_plays_${resolvedConfig.playerName}`,
      plays_used: playsUsed,
      show_remaining: resolvedConfig.showRemaining,
      src: '/clip.wav',
    }),
    { url: 'https://prairielearn.test/question', runScripts: 'outside-only' },
  );
  windows.push(dom);
  const { document } = dom.window;
  const media = document.querySelector('audio')!;
  const controls = document.querySelector<HTMLElement>('.pl-audio-player-controls')!;
  const playButton = document.querySelector<HTMLButtonElement>('.pl-audio-player-play')!;
  const count = document.querySelector<HTMLInputElement>('.pl-audio-player-playback-count')!;
  const state = { paused: true, ended: false };
  Object.defineProperties(media, {
    paused: { get: () => state.paused },
    ended: { get: () => state.ended },
    duration: { value: 10 },
  });
  const dispatch = (name: string) => media.dispatchEvent(new dom.window.Event(name));
  media.play = vi.fn(async () => {
    state.paused = false;
    state.ended = false;
    dispatch('play');
  });
  media.pause = vi.fn(() => {
    state.paused = true;
    dispatch('pause');
  });
  if (storageUnavailable) {
    Object.defineProperty(dom.window, 'localStorage', {
      get() {
        throw new Error('Storage unavailable');
      },
    });
  } else {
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
    media,
    controls,
    playButton,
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

afterEach(() => {
  for (const dom of windows.splice(0)) dom.window.close();
  vi.restoreAllMocks();
});

describe('pl-audio-player', () => {
  it('keeps native controls until custom controls initialize successfully', async () => {
    const player = createPlayer();
    expect(player.media.controls).toBe(true);
    expect(player.media.hidden).toBe(false);
    expect(player.controls.hidden).toBe(true);

    await player.initialize();

    expect(player.media.hidden).toBe(true);
    expect(player.media.controls).toBe(false);
    expect(player.controls.hidden).toBe(false);
  });

  it.each(['configuration', 'setup'])(
    'restores native controls after failed %s',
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
      expect(player.media.controls).toBe(true);
      expect(player.media.hidden).toBe(false);
      expect(player.controls.hidden).toBe(true);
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
    player.finish();
    player.media.currentTime = 0;
    player.dispatch('seeking');
    player.start();
    expect(player.count.value).toBe('2');
    expect(player.media.currentTime).toBe(0);
  });
});
