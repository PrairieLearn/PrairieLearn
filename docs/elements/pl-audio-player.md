# `pl-audio-player` element

!!! warning "CBTF audio support"

    Before using audio or video in a Computer-Based Testing Facility (CBTF), check with your CBTF staff that its computers support audio playback.

Play an audio prompt from a local file or a direct URL, with optional playback limits and controls for pausing and seeking. The player appears only in the question panel.

??? tip "Want students to submit or download an audio file?"

    - Use [`pl-file-upload`](./pl-file-upload.md) to allow students to submit an audio file.
    - Use [`pl-file-download`](./pl-file-download.md) to allow students to download the file instead of playing it within PrairieLearn.

## Sample element

Place `conversation.mp3` in the question's `clientFilesQuestion` directory:

![Screenshot of the pl-audio-player element with unlimited playback](pl-audio-player-unlimited.png)

```html title="question.html"
<pl-audio-player
  file-name="conversation.mp3"
  player-name="conversation"
  label="Unlimited playback"
></pl-audio-player>
```

---

To allow two playback sessions with pausing and resuming, but no seeking:

![Screenshot of the pl-audio-player element with limited playback](pl-audio-player-limited.png)

```html title="question.html"
<pl-audio-player
  file-name="conversation.mp3"
  player-name="conversation"
  label="Limited playback"
  max-plays="2"
></pl-audio-player>
```

## Customizations

| Attribute       | Type    | Default                 | Description                                                                                                                                                                                    |
| --------------- | ------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-pause`   | boolean | true                    | Allow pausing and resuming within the current playback session.                                                                                                                                |
| `allow-seeking` | boolean | See description         | Allow moving to another position in the audio. Defaults to true, or false when `max-plays` is set.                                                                                             |
| `directory`     | string  | `"clientFilesQuestion"` | The client-files directory containing `file-name`: `"clientFilesQuestion"` or `"clientFilesCourse"` (see [client and server files](../clientServerFiles.md)).                                  |
| `file-name`     | string  | —                       | Path to an existing audio file relative to the selected `directory`. Cannot be combined with `url`.                                                                                            |
| `label`         | string  | —                       | Plain-text label displayed above the player and used as its accessible name. Give players distinct, descriptive labels when a question includes multiple recordings. Empty labels are ignored. |
| `max-plays`     | integer | Unlimited               | Maximum number of playback sessions. Must be at least 1 when provided.                                                                                                                         |
| `player-name`   | string  | —                       | Required name, unique within the question. Must start with a letter and contain only letters, digits, underscores, and hyphens. See [player names](#player-names).                             |
| `url`           | string  | —                       | A full `http(s)://...` URL pointing directly to an audio file with a supported extension. Cannot be combined with `file-name`.                                                                 |

## Details

### Audio sources

Choose exactly one source: `file-name` or `url`. Supported file extensions are `.aac`, `.flac`, `.m4a`, `.mp3`, `.oga`, `.ogg`, and `.wav`, matched case-insensitively.

!!! warning "Audio playback depends on the device a student uses"

    Actual playback depends on the audio codec and the student's browser and operating system. The element checks extensions without inspecting or converting the audio contents. _It can not check compatibility with student systems._

Local paths use forward slashes and must stay inside the selected client-files directory. Paths such as `./clip.mp3` and `clips/./prompt.wav` are accepted; redundant `.` components and repeated slashes are normalized. Absolute paths, `..` components, and symlinks that resolve outside the selected directory are rejected. The referenced file must exist.

For a file stored in `clientFilesCourse/shared/prompt.wav`:

```html title="question.html"
<pl-audio-player
  directory="clientFilesCourse"
  file-name="shared/prompt.wav"
  player-name="shared-prompt"
></pl-audio-player>
```

Use `clientFilesQuestion` for local files in questions intended for [content sharing](../contentSharing.md), so the audio can be copied with the question.

For externally hosted audio:

```html title="question.html"
<pl-audio-player url="https://example.com/audio/prompt.mp3" player-name="prompt"></pl-audio-player>
```

The decoded URL path must end with a supported extension. Query strings and fragments do not affect this check, so a URL such as `https://example.com/prompt.mp3?token=example` is accepted. Extensionless endpoints and video files are rejected. The student's browser loads the remote audio directly; the element does not fetch it on the server.

### Player names

The `player-name` attribute is required and must be unique within a question. It identifies the player's playback count independently of its audio source.

Players using the same source need distinct explicit names, for example:

```html title="question.html"
<pl-audio-player file-name="prompt.wav" player-name="first-player"></pl-audio-player>
<pl-audio-player file-name="prompt.wav" player-name="second-player"></pl-audio-player>
```

Keep the name unchanged when correcting a source path or changing a URL's query token so existing playback counts are preserved.

### Random selection

To randomize the recording, choose a file in `generate()` in `server.py`, store its name in `data["params"]`, and pass it to `file-name`. When the answer depends on the audio, select the file and answer together:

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

The player displays a loading placeholder until its controls and playback limits are initialized. JavaScript is required for playback; if initialization fails, the player displays an error asking the student to reload the page.

A play is counted when the browser reports that audio is actually playing. A loading failure before playback starts does not use a play. Pausing and resuming stays within the same session; playing again after the audio ends starts another session. Likewise, seeking does not use another play when seeking is enabled.

Seeking is allowed by default for unlimited playback and disabled when `max-plays` is set. Set `allow-seeking="true"` or `allow-seeking="false"` to override this behavior.

Limited players include a test-sound button that plays three tones at increasing volume without using a play. This lets students check their audio before starting the recording. Limited players always show the number of plays remaining.

!!! note

    Playback limits and restrictions are enforced in the browser. They do not prevent sufficiently technical students from accessing the audio URL or changing browser storage or scripts with the browser's developer console.

### Manual grading

In the manual grading view, playback is unlimited, pausing, seeking, and muting are allowed, and the number of student plays is shown. This count is metadata and is not included as a gradable answer.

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
