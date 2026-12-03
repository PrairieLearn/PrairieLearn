# `@prairielearn/audio-player`

Private browser UI shared by PrairieLearn's audio prompt and file-upload elements.
It renders accessible playback controls, coordinates recordings on the page, and
shares the user's volume preference. It requires Bootstrap's styles.

```ts
import { getAudioMimeType, mountAudioPlayer } from '@prairielearn/audio-player';

const player = mountAudioPlayer(container, {
  source: new Blob([bytes], { type: getAudioMimeType('recording.wav') }),
  label: 'recording.wav',
});

player.pause();
player.destroy();
```

Sources can be URLs or Blobs. Playback is unlimited, pausing and seeking are enabled,
and no answer inputs or playback storage entries are created by default. Optional
`maxPlays`, `allowPause`, and `allowSeeking` settings configure listening prompts.
`tracking` binds an existing hidden input and an optional local-storage key to the
playback count; the element remains responsible for naming its input and storage key.

Destroy a player before replacing it. Destruction is also automatic when its mount
container is removed from the document. The package owns and revokes URLs created
for Blob sources; URLs supplied as strings remain the caller's responsibility.

The build produces `dist/index.js`, a self-contained ES module for element import
maps, and `dist/styles.css`, loaded through `nodeModulesStyles`. Both elements must
map `@prairielearn/audio-player` to the same bundle so they share playback and volume
state. The package does not depend on element controllers, Python, or question-page
scripts.
