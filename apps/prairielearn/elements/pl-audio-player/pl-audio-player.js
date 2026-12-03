$(() => {
  const containers = document.querySelectorAll('[data-pl-audio-player-config]');
  for (const container of containers) {
    if (container.dataset.plAudioPlayerMounted) continue;
    container.dataset.plAudioPlayerMounted = 'true';
    const root = container.querySelector('[data-pl-audio-player-root]');
    import('@prairielearn/audio-player').then(
      ({ mountAudioPlayer }) => {
        if (!root.isConnected) return;
        const config = JSON.parse(container.dataset.plAudioPlayerConfig);
        mountAudioPlayer(root, {
          ...config,
          tracking: {
            input: container.querySelector('.pl-audio-player-playback-count'),
            storageKey: config.variantId
              ? `pl-audio-player:v3:${config.variantId}:${config.playerName}`
              : null,
          },
        });
      },
      (error) => {
        console.error(error);
        root.textContent = 'Audio player could not be loaded. Reload the page to try again.';
      },
    );
  }
});
