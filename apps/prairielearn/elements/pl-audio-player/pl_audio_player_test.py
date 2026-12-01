from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Any

import lxml.html
import pytest

audio_player = importlib.import_module("pl-audio-player")


@pytest.fixture
def data(tmp_path: Path) -> dict[str, Any]:
    question_root = tmp_path / "question"
    course_root = tmp_path / "course"
    question_root.mkdir()
    course_root.mkdir()
    return {
        "params": {},
        "variant_seed": 12345,
        "manual_grading": False,
        "panel": "question",
        "options": {
            "client_files_question_path": str(question_root),
            "client_files_course_path": str(course_root),
            "client_files_question_url": "/q/7/clientFilesQuestion",
            "client_files_course_url": "/pl/course/4/clientFilesCourse",
            "variant_id": 99,
        },
    }


def write_media(data: dict[str, Any], relative: str, *, course: bool = False) -> Path:
    option = "client_files_course_path" if course else "client_files_question_path"
    path = Path(data["options"][option]) / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"demo media")
    return path


def prepare(html: str, data: dict[str, Any]) -> None:
    audio_player.prepare(html, data)


def render(html: str, data: dict[str, Any]) -> str:
    return audio_player.render(html, data)


def parse(html: str, data: dict[str, Any]) -> None:
    audio_player.parse(html, data)


def test_explicit_question_file_is_resolved_and_rendered(data: dict[str, Any]) -> None:
    write_media(data, "clips/hello.wav")
    html = '<pl-audio-player file-name="clips/hello.wav" player-name="hello"></pl-audio-player>'

    prepare(html, data)
    output = render(html, data)

    assert (
        data["params"][audio_player.PARAMS_KEY]["hello"]["file_name"]
        == "clips/hello.wav"
    )
    assert 'src="/q/7/clientFilesQuestion/clips/hello.wav"' in output
    document = lxml.html.fragment_fromstring(output)
    audio = document.xpath(".//audio")[0]
    assert "controls" in audio.attrib
    assert "hidden" not in audio.attrib
    assert "hidden" in document.xpath(".//div[@role='group']")[0].attrib


def test_external_url_is_preserved_and_rendered(data: dict[str, Any]) -> None:
    html = (
        '<pl-audio-player url="https://cdn.example.test/media/clip.mp3?token=a%20b&amp;v=2" '
        'player-name="external">'
        "</pl-audio-player>"
    )

    prepare(html, data)
    output = render(html, data)
    document = lxml.html.fragment_fromstring(output)
    source = document.xpath(".//source")[0]

    assert data["params"][audio_player.PARAMS_KEY]["external"] == {
        "url": "https://cdn.example.test/media/clip.mp3?token=a%20b&v=2",
    }
    assert source.attrib == {
        "src": "https://cdn.example.test/media/clip.mp3?token=a%20b&v=2",
        "type": "audio/mpeg",
    }
    config = json.loads(document.attrib["data-pl-audio-player-config"])
    assert config["externalAudio"] is True
    assert "<audio" in output


@pytest.mark.parametrize(
    ("extension", "mime_type"),
    [
        ("aac", "audio/aac"),
        ("flac", "audio/flac"),
        ("m4a", "audio/mp4"),
        ("mp3", "audio/mpeg"),
        ("oga", "audio/ogg"),
        ("ogg", "audio/ogg"),
        ("wav", "audio/wav"),
    ],
)
@pytest.mark.parametrize("uppercase", [False, True])
@pytest.mark.parametrize("source_kind", ["question", "course", "url"])
def test_supported_audio_sources_render_only_audio(
    data: dict[str, Any],
    extension: str,
    mime_type: str,
    uppercase: bool,
    source_kind: str,
) -> None:
    suffix = extension.upper() if uppercase else extension
    file_name = f"clips/prompt.{suffix}"
    if source_kind == "url":
        attribute = f'url="https://cdn.example.test/{file_name}"'
        expected_url = f"https://cdn.example.test/{file_name}"
    else:
        course = source_kind == "course"
        write_media(data, file_name, course=course)
        directory = "clientFilesCourse" if course else "clientFilesQuestion"
        attribute = f'file-name="{file_name}" directory="{directory}"'
        option = "client_files_course_url" if course else "client_files_question_url"
        expected_url = f"{data['options'][option]}/{file_name}"
    html = f'<pl-audio-player {attribute} player-name="prompt"></pl-audio-player>'

    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))

    assert len(document.xpath(".//audio")) == 1
    assert not document.xpath(".//video | .//iframe")
    assert document.xpath(".//audio/source")[0].attrib == {
        "src": expected_url,
        "type": mime_type,
    }


@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/watch?v=VIDEO_ID",
        "https://youtu.be/VIDEO_ID?t=43",
        "https://m.youtube.com/shorts/VIDEO_ID",
        "https://www.youtube.com/live/VIDEO_ID",
        "https://www.youtube-nocookie.com/embed/VIDEO_ID",
        "https://youtube.com/pretend.mp3",
        "https://YOUTUBE.COM./pretend.mp3",
    ],
)
def test_youtube_urls_are_rejected(data: dict[str, Any], url: str) -> None:
    html = f'<pl-audio-player url="{url}" player-name="youtube"></pl-audio-player>'

    with pytest.raises(ValueError, match="YouTube URLs are not supported"):
        prepare(html, data)


@pytest.mark.parametrize("extension", ["mp4", "m4v", "mov", "ogv", "webm", "txt", ""])
@pytest.mark.parametrize("source_kind", ["file-name", "url", "extensions"])
def test_unsupported_sources_and_filters_are_rejected(
    data: dict[str, Any], extension: str, source_kind: str
) -> None:
    file_name = f"clip.{extension.upper()}" if extension else "clip"
    if source_kind == "url":
        attribute = (
            f'url="https://cdn.example.test/{file_name}?download=clip.mp3#clip.wav"'
        )
    elif source_kind == "extensions":
        attribute = (
            f'source-directory="clips" randomize="true" extensions="wav,{extension}"'
        )
    else:
        write_media(data, file_name)
        attribute = f'file-name="{file_name}"'
    html = f'<pl-audio-player {attribute} player-name="invalid"></pl-audio-player>'

    with pytest.raises(ValueError, match=r"audio extension|empty entries"):
        prepare(html, data)


@pytest.mark.parametrize("media_type", ["auto", "audio", "video"])
def test_removed_media_type_attribute_is_rejected(
    data: dict[str, Any], media_type: str
) -> None:
    html = (
        f'<pl-audio-player url="https://cdn.example.test/clip.mp3" '
        f'media-type="{media_type}" player-name="removed"></pl-audio-player>'
    )

    with pytest.raises(ValueError, match="media-type"):
        prepare(html, data)


def test_external_url_extension_is_decoded_without_changing_source(
    data: dict[str, Any],
) -> None:
    url = "https://cdn.example.test/folder%20name/clip%2EMP3?token=a%20b&file=video.mp4#end"
    html = (
        f'<pl-audio-player url="{url.replace("&", "&amp;")}" '
        'player-name="escaped"></pl-audio-player>'
    )

    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//source")[0].attrib == {"src": url, "type": "audio/mpeg"}


@pytest.mark.parametrize(
    "path", ["clip.mp3/", "clip.mp3%2F", "playback?file=clip.mp3", "playback#clip.wav"]
)
def test_url_requires_an_audio_suffix_on_the_final_path_segment(
    data: dict[str, Any], path: str
) -> None:
    html = (
        f'<pl-audio-player url="https://cdn.example.test/{path}" '
        'player-name="endpoint"></pl-audio-player>'
    )

    with pytest.raises(ValueError, match="Unsupported audio extension"):
        prepare(html, data)


@pytest.mark.parametrize("extensions", ["", 'extensions="wav, MP3"'])
def test_directory_discovery_filters_extensions_and_persists_selection(
    data: dict[str, Any], extensions: str
) -> None:
    write_media(data, "clips/a.WAV")
    write_media(data, "clips/b.mp3")
    write_media(data, "clips/ignore.mp4")
    write_media(data, "clips/ignore.txt")
    write_media(data, "clips/nested/ignore.wav")
    html = (
        '<pl-audio-player source-directory="clips" randomize="true" '
        f'{extensions} player-name="discovery"></pl-audio-player>'
    )

    prepare(html, data)
    selected = data["params"][audio_player.PARAMS_KEY]["discovery"]["file_name"]
    write_media(data, "clips/new.wav")
    output = render(html, data)

    assert selected in {"clips/a.WAV", "clips/b.mp3"}
    assert f"/q/7/clientFilesQuestion/{selected}" in output


def test_random_selection_changes_with_variant_seed(data: dict[str, Any]) -> None:
    for index in range(10):
        write_media(data, f"clips/{index}.wav")
    html = (
        '<pl-audio-player source-directory="clips" randomize="true" '
        'player-name="random"></pl-audio-player>'
    )

    selected = set()
    for seed in range(20):
        variant: dict[str, Any] = {**data, "params": {}, "variant_seed": seed}
        prepare(html, variant)
        selected.add(variant["params"][audio_player.PARAMS_KEY]["random"]["file_name"])

    assert len(selected) > 1


def test_multiple_instances_have_independent_selections_and_names(
    data: dict[str, Any],
) -> None:
    for index in range(8):
        write_media(data, f"clips/{index}.wav")
    first_html = (
        '<pl-audio-player source-directory="clips" randomize="true" '
        'player-name="first"></pl-audio-player>'
    )
    second_html = (
        '<pl-audio-player source-directory="clips" randomize="true" '
        'player-name="second"></pl-audio-player>'
    )

    prepare(first_html, data)
    prepare(second_html, data)

    state = data["params"][audio_player.PARAMS_KEY]
    assert set(state) == {"first", "second"}
    assert state["first"]["file_name"] != state["second"]["file_name"]


@pytest.mark.parametrize("unsupported_files", [False, True])
def test_empty_or_missing_discovery_directory_has_clear_error(
    data: dict[str, Any], unsupported_files: bool
) -> None:
    Path(data["options"]["client_files_question_path"], "empty").mkdir()
    if unsupported_files:
        write_media(data, "empty/clip.mp4")
        write_media(data, "empty/notes.txt")

    with pytest.raises(ValueError, match="No supported audio files"):
        prepare(
            '<pl-audio-player source-directory="empty" randomize="true" '
            'player-name="empty"></pl-audio-player>',
            data,
        )
    with pytest.raises(FileNotFoundError, match=r"Directory .* not found"):
        prepare(
            '<pl-audio-player source-directory="missing" randomize="true" '
            'player-name="missing"></pl-audio-player>',
            {**data, "params": {}},
        )


def test_missing_file_and_path_traversal_are_rejected(data: dict[str, Any]) -> None:
    with pytest.raises(FileNotFoundError, match="not found"):
        prepare(
            '<pl-audio-player file-name="missing.wav" player-name="missing"></pl-audio-player>',
            data,
        )

    for path in ("../secret.wav", "/absolute.wav", "nested/../../secret.wav"):
        with pytest.raises(ValueError, match="stay inside"):
            prepare(
                f'<pl-audio-player file-name="{path}" player-name="path"></pl-audio-player>',
                {**data, "params": {}},
            )


def test_directory_discovery_rejects_symlink_escape(
    data: dict[str, Any], tmp_path: Path
) -> None:
    directory = Path(data["options"]["client_files_question_path"], "clips")
    directory.mkdir()
    outside = tmp_path / "outside.wav"
    outside.write_bytes(b"outside")
    (directory / "escape.wav").symlink_to(outside)

    with pytest.raises(ValueError, match="resolves outside"):
        prepare(
            '<pl-audio-player source-directory="clips" randomize="true" '
            'player-name="escape"></pl-audio-player>',
            data,
        )


@pytest.mark.parametrize(
    ("html", "message"),
    [
        (
            '<pl-audio-player file-name="clip.wav"></pl-audio-player>',
            "player-name",
        ),
        (
            '<pl-audio-player player-name="main"></pl-audio-player>',
            "Provide file-name",
        ),
        (
            (
                '<pl-audio-player file-name="clip.wav" randomize="true" '
                'player-name="main"></pl-audio-player>'
            ),
            "cannot be combined",
        ),
        (
            (
                '<pl-audio-player source-directory="clips" randomize="false" '
                'player-name="main"></pl-audio-player>'
            ),
            "Provide file-name",
        ),
        (
            (
                '<pl-audio-player file-name="clip.wav" max-plays="0" '
                'player-name="main"></pl-audio-player>'
            ),
            "at least 1",
        ),
        (
            '<pl-audio-player file-name="clip.wav" player-name="not valid"></pl-audio-player>',
            "player-name",
        ),
        (
            (
                '<pl-audio-player file-name="clip.wav" allow-muting="sometimes" '
                'player-name="main"></pl-audio-player>'
            ),
            "allow-muting",
        ),
        (
            (
                '<pl-audio-player file-name="clip.wav" '
                'allow-overlapping-playback="sometimes" '
                'player-name="main"></pl-audio-player>'
            ),
            "allow-overlapping-playback",
        ),
        (
            (
                '<pl-audio-player source-directory="clips" randomize="true" '
                'extensions="mp4" '
                'player-name="main"></pl-audio-player>'
            ),
            "Unsupported audio extensions",
        ),
        (
            (
                '<pl-audio-player url="ftp://media.example.test/clip.mp3" '
                'player-name="main"></pl-audio-player>'
            ),
            "absolute HTTP",
        ),
        (
            (
                '<pl-audio-player url="https://media.example.test/playback" '
                'player-name="main"></pl-audio-player>'
            ),
            "Unsupported audio extension",
        ),
        (
            (
                '<pl-audio-player url="https://media.example.test/clip.mp4" '
                'player-name="main"></pl-audio-player>'
            ),
            "Unsupported audio extension",
        ),
        (
            (
                '<pl-audio-player file-name="clip.wav" '
                'url="https://media.example.test/clip.wav" '
                'player-name="main"></pl-audio-player>'
            ),
            "cannot be combined",
        ),
        (
            (
                '<pl-audio-player url="https://www.youtube.com/watch?v=VIDEO_ID" '
                'max-plays="2" player-name="main"></pl-audio-player>'
            ),
            "YouTube URLs are not supported",
        ),
        (
            (
                '<pl-audio-player url="https://www.youtube.com/watch" '
                'player-name="main"></pl-audio-player>'
            ),
            "YouTube URLs are not supported",
        ),
    ],
)
def test_invalid_configurations_are_rejected(
    data: dict[str, Any], html: str, message: str
) -> None:
    write_media(data, "clip.wav")
    Path(data["options"]["client_files_question_path"], "clips").mkdir(exist_ok=True)

    with pytest.raises(ValueError, match=message):
        prepare(html, data)


def test_duplicate_explicit_player_name_is_rejected(data: dict[str, Any]) -> None:
    write_media(data, "clip.wav")
    html = '<pl-audio-player file-name="clip.wav" player-name="same"></pl-audio-player>'

    prepare(html, data)
    with pytest.raises(ValueError, match="Duplicate player-name"):
        prepare(html, data)


def test_render_configuration_uses_variant_and_stable_player_nameentity(
    data: dict[str, Any],
) -> None:
    write_media(data, "folder name/clip.wav")
    html = (
        '<pl-audio-player file-name="folder name/clip.wav" player-name="prompt" '
        'max-plays="2" allow-pause="false" allow-seeking="false" '
        'allow-overlapping-playback="true"></pl-audio-player>'
    )

    prepare(html, data)
    output = render(html, data)
    document = lxml.html.fragment_fromstring(output)
    config = json.loads(document.attrib["data-pl-audio-player-config"])

    assert "folder%20name/clip.wav" in output
    assert config == {
        "allowMuting": False,
        "allowOverlappingPlayback": True,
        "allowPause": False,
        "allowSeeking": False,
        "externalAudio": False,
        "maxPlays": 2,
        "playerName": "prompt",
        "showRemaining": True,
        "variantId": "99",
    }


@pytest.mark.parametrize("panel", ["submission", "answer"])
def test_player_only_renders_in_question_panel(
    data: dict[str, Any], panel: str
) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" player-name="panel"></pl-audio-player>'
    )
    prepare(html, data)
    data["panel"] = panel

    assert render(html, data) == ""


def test_player_is_unrestricted_in_manual_grading_view(data: dict[str, Any]) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" player-name="grading" max-plays="1" '
        'allow-muting="false" allow-overlapping-playback="false" '
        'allow-pause="false" allow-seeking="false"></pl-audio-player>'
    )
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}grading"
    data["raw_submitted_answers"] = {count_name: "1"}
    prepare(html, data)
    data["manual_grading"] = True

    document = lxml.html.fragment_fromstring(render(html, data))
    config = json.loads(document.attrib["data-pl-audio-player-config"])

    assert config == {
        "allowMuting": True,
        "allowOverlappingPlayback": True,
        "allowPause": True,
        "allowSeeking": True,
        "externalAudio": False,
        "maxPlays": None,
        "playerName": "grading",
        "showRemaining": False,
        "variantId": "99",
    }
    assert not document.xpath(
        ".//button[contains(@class, 'pl-audio-player-test-sound')]"
    )
    assert not document.xpath(".//span[contains(@class, 'pl-audio-player-remaining')]")
    grading_count = document.xpath(
        ".//span[contains(@class, 'pl-audio-player-grading-play-count')]"
    )[0]
    assert grading_count.text_content() == "Student played this audio 1 time."


def test_player_messages_share_one_line_below_the_controls(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" max-plays="1" '
        'allow-pause="false" player-name="messages"></pl-audio-player>'
    )

    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))
    warning = document.xpath(
        ".//span[contains(concat(' ', normalize-space(@class), ' '), "
        "' pl-audio-player-playback-warning ')]"
    )[0]
    remaining = document.xpath(
        ".//span[contains(concat(' ', normalize-space(@class), ' '), "
        "' pl-audio-player-remaining ')]"
    )[0]
    status = document.xpath(
        ".//span[contains(concat(' ', normalize-space(@class), ' '), "
        "' pl-audio-player-status ')]"
    )[0]
    message_line = warning.getparent()

    assert "text-danger" in warning.classes
    assert "hidden" in warning.attrib
    assert "text-nowrap" in message_line.classes
    assert message_line is remaining.getparent()
    assert message_line is status.getparent()
    assert "pl-audio-player-controls" in message_line.getprevious().classes
    assert warning.getnext() is remaining
    assert remaining.getnext() is status


def test_audio_buttons_render_accessible_svg_icons(data: dict[str, Any]) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" max-plays="2" '
        'player-name="icons"></pl-audio-player>'
    )

    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))
    play_button = document.xpath(".//button[contains(@class, 'pl-audio-player-play')]")[
        0
    ]
    mute_button = document.xpath(".//button[contains(@class, 'pl-audio-player-mute')]")[
        0
    ]
    test_sound_button = document.xpath(
        ".//button[contains(@class, 'pl-audio-player-test-sound')]"
    )[0]

    assert play_button.text_content().strip() == ""
    assert play_button.attrib["aria-label"] == "Play"
    assert play_button.attrib["data-icon"] == "play"
    assert {icon.attrib["class"] for icon in play_button.xpath("./svg")} == {
        "pl-audio-player-icon pl-audio-player-icon-play",
        "pl-audio-player-icon pl-audio-player-icon-pause",
        "pl-audio-player-icon pl-audio-player-icon-loading",
    }

    assert mute_button.text_content().strip() == ""
    assert mute_button.attrib["aria-label"] == "Mute"
    assert mute_button.attrib["data-icon"] == "volume"
    assert {icon.attrib["class"] for icon in mute_button.xpath("./svg")} == {
        "pl-audio-player-icon pl-audio-player-icon-volume",
        "pl-audio-player-icon pl-audio-player-icon-muted",
    }

    assert test_sound_button.text_content().strip() == ""
    assert test_sound_button.attrib["aria-label"] == "Play test sound"
    test_sound_tooltip = test_sound_button.getnext()
    audio_controls = test_sound_button.getparent().getparent()
    assert "pl-audio-player-audio-buttons" in audio_controls.classes
    assert audio_controls.attrib["aria-label"] == "Audio controls"
    assert mute_button.getparent().getparent() is audio_controls
    assert test_sound_tooltip.attrib["role"] == "tooltip"
    assert test_sound_tooltip.text_content().strip() == "Check Audio"
    assert (
        test_sound_button.attrib["aria-describedby"] == test_sound_tooltip.attrib["id"]
    )
    assert {icon.attrib["class"] for icon in test_sound_button.xpath("./svg")} == {
        "pl-audio-player-icon pl-audio-player-icon-test-sound"
    }

    for icon in (
        play_button.xpath("./svg")
        + test_sound_button.xpath("./svg")
        + mute_button.xpath("./svg")
    ):
        assert icon.attrib["aria-hidden"] == "true"
        assert icon.attrib["focusable"] == "false"


def test_test_sound_button_only_renders_for_limited_playback(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    unlimited = (
        '<pl-audio-player file-name="clip.wav" player-name="free"></pl-audio-player>'
    )
    limited = (
        '<pl-audio-player file-name="clip.wav" max-plays="1" '
        'player-name="limited"></pl-audio-player>'
    )

    prepare(unlimited, data)
    prepare(limited, data)
    unlimited_document = lxml.html.fragment_fromstring(render(unlimited, data))
    limited_document = lxml.html.fragment_fromstring(render(limited, data))

    assert not unlimited_document.xpath(
        ".//button[contains(@class, 'pl-audio-player-test-sound')]"
    )
    assert (
        len(
            limited_document.xpath(
                ".//button[contains(@class, 'pl-audio-player-test-sound')]"
            )
        )
        == 1
    )


def test_playback_count_is_restored_from_submission_and_excluded_from_answers(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" player-name="prompt" '
        'max-plays="2"></pl-audio-player>'
    )
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}prompt"
    data["raw_submitted_answers"] = {count_name: "1"}
    data["submitted_answers"] = {count_name: "1", "answer": "kept"}

    prepare(html, data)
    output = render(html, data)
    document = lxml.html.fragment_fromstring(output)
    count_input = document.xpath(
        ".//input[contains(@class, 'pl-audio-player-playback-count')]"
    )[0]

    assert count_input.attrib == {
        "class": "pl-audio-player-playback-count",
        "data-skip-unload-check": "true",
        "name": count_name,
        "type": "hidden",
        "value": "1",
    }

    parse(html, data)
    assert data["submitted_answers"] == {"answer": "kept"}
    assert data["raw_submitted_answers"] == {count_name: "1"}


@pytest.mark.parametrize(
    ("attributes", "expected"),
    [
        ("", True),
        ('max-plays="2"', False),
        ('max-plays="2" allow-muting="true"', True),
        ('allow-muting="false"', False),
    ],
)
def test_allow_muting_resolves_auto_and_explicit_values(
    data: dict[str, Any], attributes: str, expected: bool
) -> None:
    write_media(data, "clip.wav")
    html = (
        f'<pl-audio-player file-name="clip.wav" player-name="muting" '
        f"{attributes}></pl-audio-player>"
    )

    prepare(html, data)
    output = render(html, data)
    document = lxml.html.fragment_fromstring(output)
    config = json.loads(document.attrib["data-pl-audio-player-config"])

    assert config["allowMuting"] is expected


@pytest.mark.parametrize(
    ("attributes", "expected"),
    [
        ("", True),
        ('allow-seeking="auto"', True),
        ('max-plays="2"', False),
        ('max-plays="2" allow-seeking="auto"', False),
        ('max-plays="2" allow-seeking="true"', True),
        ('allow-seeking="false"', False),
    ],
)
def test_allow_seeking_resolves_auto_and_explicit_values(
    data: dict[str, Any], attributes: str, expected: bool
) -> None:
    write_media(data, "clip.wav")
    html = (
        f'<pl-audio-player file-name="clip.wav" player-name="seeking" '
        f"{attributes}></pl-audio-player>"
    )
    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))
    config = json.loads(document.attrib["data-pl-audio-player-config"])

    assert config["allowSeeking"] is expected
