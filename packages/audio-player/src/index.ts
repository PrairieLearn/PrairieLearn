import {
  AudioPlayerController,
  type AudioPlayerHandle,
  type AudioPlayerOptions,
} from './controller.js';
import { playerMarkup } from './template.js';

export type { AudioPlayerHandle, AudioPlayerOptions } from './controller.js';

const AUDIO_MIME_TYPES: Record<string, string> = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

export function getAudioMimeType(filename: string): string | undefined {
  return AUDIO_MIME_TYPES[filename.slice(filename.lastIndexOf('.')).toLowerCase()];
}

export function mountAudioPlayer(
  container: HTMLElement,
  options: AudioPlayerOptions,
): AudioPlayerHandle {
  const template = container.ownerDocument.createElement('template');
  template.innerHTML = playerMarkup({
    id: container.ownerDocument.defaultView!.crypto.randomUUID(),
    label: options.label,
    limited: options.maxPlays != null,
  }).toString();
  container.replaceChildren(template.content);
  return new AudioPlayerController(container, options);
}
