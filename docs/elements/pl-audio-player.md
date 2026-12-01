# `pl-audio-player` element

!!! warning "CBTF audio support"

    Before using audio or video in a Computer-Based Testing Facility (CBTF), check with your CBTF staff that its computers support audio playback.

Play an audio prompt from a local file or a direct URL, with optional playback limits and controls for pausing and seeking. The player appears only in the question panel.

??? tip "Want students to submit or download an audio file?"

    - Use [`pl-file-upload`](./pl-file-upload.md) to allow students to submit an audio file.
    - Use [`pl-file-download`](./pl-file-download.md) to allow students to download the file instead of playing it within PrairieLearn.

## Sample element

Place `conversation.mp3` in the question's `clientFilesQuestion` directory:

```html title="question.html"
<pl-audio-player file-name="conversation.mp3"></pl-audio-player>
```

To allow two playback sessions with pausing and resuming, but no seeking:

```html title="question.html"
<pl-audio-player file-name="conversation.mp3" max-plays="2" label="Conversation"></pl-audio-player>
```

## Customizations

| Attribute          | Type    | Default                 | Description                                                                                                                                                                                                            |
| ------------------ | ------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-pause`      | boolean | true                    | Allow pausing and resuming within the current playback session.                                                                                                                                                        |
| `allow-seeking`    | boolean | See description         | Allow moving to another position in the audio. Defaults to true, or false when `max-plays` is set.                                                                                                                     |
| `directory`        | string  | `"clientFilesQuestion"` | The client-files directory containing `file-name` or `source-directory`: `"clientFilesQuestion"` or `"clientFilesCourse"` (see [client and server files](../clientServerFiles.md)). Does not affect external URLs.     |
| `file-name`        | string  | —                       | Path to an existing audio file relative to the selected `directory`. Cannot be combined with `url` or `source-directory`.                                                                                              |
| `label`            | string  | —                       | Plain-text label displayed above the player and used as its accessible name. Give players distinct, descriptive labels when a question includes multiple recordings. Empty or whitespace-only labels are ignored.      |
| `max-plays`        | integer | Unlimited               | Maximum number of playback sessions. Must be at least 1 when provided.                                                                                                                                                 |
| `player-name`      | string  | Derived from source     | Optional name, unique within the question. Must start with a letter and contain only letters, digits, underscores, and hyphens. See [player names](#player-names).                                                     |
| `source-directory` | string  | —                       | Select a random audio file from this directory, relative to the selected `directory`. Only files directly inside it are considered. Use `"."` for the client-files root. Cannot be combined with `file-name` or `url`. |
| `url`              | string  | —                       | Absolute HTTP(S) URL pointing directly to an audio file with a supported extension. Cannot be combined with `file-name` or `source-directory`.                                                                         |

## Details

### Audio sources

Choose exactly one source: `file-name`, `url`, or `source-directory`.

Supported file extensions are `.aac`, `.flac`, `.m4a`, `.mp3`, `.oga`, `.ogg`, and `.wav`, matched case-insensitively. Actual playback depends on the audio codec and the student's browser and operating system. The element checks extensions without inspecting or converting the audio contents.

Local paths use forward slashes and must stay inside the selected client-files directory. Absolute paths, `..` components, and paths such as `./clip.mp3` are rejected. The referenced file or directory must exist.

For a file stored in `clientFilesCourse/shared/prompt.wav`:

```html title="question.html"
<pl-audio-player directory="clientFilesCourse" file-name="shared/prompt.wav"></pl-audio-player>
```

Use `clientFilesQuestion` for local files in questions intended for [content sharing](../contentSharing.md), so the audio can be copied with the question.

For externally hosted audio:

```html title="question.html"
<pl-audio-player url="https://example.com/audio/prompt.mp3"></pl-audio-player>
```

The decoded URL path must end with a supported extension. Query strings and fragments do not affect this check, so a URL such as `https://example.com/prompt.mp3?token=example` is accepted. Extensionless endpoints, video files, and YouTube URLs are rejected. The student's browser loads the remote audio directly; the element does not fetch it on the server.

### Player names

When `player-name` is omitted, the element derives a stable name from the source attribute and its value, including the selected `directory` for local sources. For `source-directory`, the name identifies the directory rather than the selected recording. Labels do not affect player names.

Players using the same source need distinct explicit names, for example:

```html title="question.html"
<pl-audio-player
  file-name="prompt.wav"
  label="First listening"
  player-name="first"
></pl-audio-player>
<pl-audio-player
  file-name="prompt.wav"
  label="Second listening"
  player-name="second"
></pl-audio-player>
```

Keep names stable to preserve playback counts for existing variants. Set an explicit name when a source value may change, such as a URL with a changing query token or a templated file name.

### Random selection

To choose a file from the question's `clientFilesQuestion/clips` directory:

```html title="question.html"
<pl-audio-player label="Listening prompt" source-directory="clips"></pl-audio-player>
```

Selection is deterministic for the variant seed, player name, source directory, and available files. The selected path is saved during variant preparation, so rendering the same variant does not choose another file. Subdirectories and unsupported files are skipped. A missing directory or a directory without eligible files produces an error.

Use this selection mode when the chosen recording does not change the correct answer. When the answer depends on the audio, select the file and answer together in `generate()` instead:

```python title="server.py"
import random


def generate(data):
    clip, direction = random.choice([
        ("north.wav", "north"),
        ("south.wav", "south"),
    ])
    data["params"]["clip"] = clip
    data["correct_answers"]["direction"] = direction
```

```html title="question.html"
<pl-audio-player file-name="{{params.clip}}" player-name="direction-prompt"></pl-audio-player>
<pl-string-input answers-name="direction" label="Direction:"></pl-string-input>
```

### Playback limits and controls

The player displays a loading placeholder until its controls and playback limits are initialized. Native browser controls stay hidden. JavaScript is required for playback; if initialization fails, the player displays an error asking the student to reload the page.

A play is counted when the browser reports that audio is actually playing. A loading failure before playback starts does not use a play. Pausing and resuming stays within the same session; playing again after the audio ends starts another session. With seeking enabled, moving within the active session does not use another play.

Seeking is allowed by default for unlimited playback and disabled when `max-plays` is set. Set `allow-seeking="true"` or `allow-seeking="false"` to override this behavior.

When seeking is enabled, circular-arrow buttons on either side of Play move backward or forward five seconds, stopping at the recording's beginning or end. These buttons preserve the current playing or paused state and do not use another play within an active session. When seeking is disabled, the buttons are hidden and the progress bar has no draggable handle.

Limited players include a test-sound button that plays three tones at increasing volume without using a play. This lets students check their audio before starting the recording. During the test, an ear icon and three progressively larger dots temporarily replace the seek bar without changing the player's layout. Each dot lights while its tone plays, and all dots dim between tones. The indicators also remain visible with all dots dim for 300 ms before the first tone and after the last tone. The test button turns blue and stays disabled until the tones finish. The button is hidden if the browser cannot play the test sound. Starting or resuming a limited recording is disabled while the player is muted or at zero volume. Unmute or increase the volume to enable playback.

Limited players always show the number of plays remaining. The count decreases when a session starts. A student can finish or resume the final session even when the count reaches zero. After that session ends, further playback is disabled.

Playback counts are saved in browser storage for each variant and player and included when the student saves or submits the question. On initialization, the greater of the stored and submitted counts is restored. Reloading or reopening the same variant retains its count; a new variant has a separate count. Playback position and the active session are not restored, so starting audio after a reload uses another play. If browser storage is unavailable, counts still travel with submissions, but unsaved progress may be lost on reload.

While a limited session is active, the player marks the question form as changed so that leaving the page triggers the unsaved-changes warning. When the audio ends, the player clears its contribution to that warning.

Starting one player pauses other active players on the page, including in manual grading. If another player disallows pausing, the new playback is blocked without using a play.

Muting and zero volume are always allowed. Volume, including zero, is remembered across players on the same site and later page loads. Muting an individual player is not remembered or shared. System volume and browser-tab muting are outside the player's controls.

!!! note

    Playback limits and restrictions are enforced in the browser. They do not prevent students from accessing the audio URL or changing browser storage or scripts. Do not rely on playback counts as authoritative grading evidence.

### Manual grading

In the manual grading view, playback is unlimited, pausing, seeking, and muting are allowed, and the remaining count is hidden. The player shows the student's playback count from the submission. This count is metadata and is not included as a gradable answer.

## Example implementations

- [element/audioPlayer] demonstrates unlimited and limited playback, uninterrupted playback,
  random selection, and graded listening questions using local recordings.

## See also

- [Video playback to embed YouTube videos.](../question/video.md)
- [`pl-figure` to display an image.](pl-figure.md)
- [`pl-file-download` to provide a downloadable file.](pl-file-download.md)
- [`pl-string-input` to collect a response to an audio prompt.](pl-string-input.md)

---

[element/audioPlayer]: https://github.com/PrairieLearn/PrairieLearn/tree/master/exampleCourse/questions/element/audioPlayer
