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
        "ai_grading": False,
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
    write_media(data, "clips/hello world.wav")
    html = (
        '<pl-audio-player file-name="clips/hello world.wav" '
        'player-name="hello"></pl-audio-player>'
    )

    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//audio")[0].attrib["src"] == (
        "/q/7/clientFilesQuestion/clips/hello%20world.wav"
    )
    audio = document.xpath(".//audio")[0]
    assert "controls" not in audio.attrib
    assert "hidden" in audio.attrib


@pytest.mark.parametrize("source_kind", ["question", "course", "url"])
@pytest.mark.parametrize("prepared", [False, True])
def test_explicit_audio_sources_render_with_or_without_prepared_state(
    data: dict[str, Any], source_kind: str, prepared: bool
) -> None:
    file_name = "clips/prompt.WAV"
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

    if prepared:
        prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//audio")[0].attrib["src"] == expected_url


@pytest.mark.parametrize("attribute", ["file-name", "url"])
def test_direct_source_edits_render_without_a_prepared_entry(
    data: dict[str, Any], attribute: str
) -> None:
    if attribute == "file-name":
        write_media(data, "before.wav")
        write_media(data, "after.wav")
        source = "before.wav"
        expected_url = "/q/7/clientFilesQuestion/after.wav"
    else:
        source = "https://example.test/before.wav"
        expected_url = "https://example.test/after.wav"
    html = f'<pl-audio-player {attribute}="{source}"></pl-audio-player>'
    prepare(html, data)
    prepared_state = data["params"][audio_player.PARAMS_KEY].copy()

    document = lxml.html.fragment_fromstring(
        render(html.replace("before.wav", "after.wav"), data)
    )

    assert document.xpath(".//audio")[0].attrib["src"] == expected_url
    assert data["params"][audio_player.PARAMS_KEY] == prepared_state


def test_directory_source_requires_a_prepared_selection(data: dict[str, Any]) -> None:
    html = '<pl-audio-player source-directory="clips"></pl-audio-player>'

    with pytest.raises(ValueError, match="No prepared audio selection"):
        render(html, data)


@pytest.mark.parametrize(
    "url", ["https://youtu.be/VIDEO_ID", "https://YOUTUBE.COM./pretend.mp3"]
)
def test_youtube_urls_are_rejected(data: dict[str, Any], url: str) -> None:
    html = f'<pl-audio-player url="{url}" player-name="youtube"></pl-audio-player>'

    with pytest.raises(ValueError, match="YouTube URLs are not supported"):
        prepare(html, data)


def test_unsupported_file_extension_is_rejected(data: dict[str, Any]) -> None:
    write_media(data, "clip.mp4")
    html = (
        '<pl-audio-player file-name="clip.mp4" player-name="invalid"></pl-audio-player>'
    )

    with pytest.raises(ValueError, match="audio extension"):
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

    assert document.xpath(".//audio")[0].attrib["src"] == url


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


def test_directory_discovery_filters_extensions_and_persists_selection(
    data: dict[str, Any],
) -> None:
    write_media(data, "clips/a.WAV")
    write_media(data, "clips/b.mp3")
    write_media(data, "clips/ignore.mp4")
    write_media(data, "clips/ignore.txt")
    write_media(data, "clips/nested/ignore.wav")
    html = (
        '<pl-audio-player source-directory="clips" '
        'player-name="discovery"></pl-audio-player>'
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
        '<pl-audio-player source-directory="clips" '
        'player-name="random"></pl-audio-player>'
    )

    selected = set()
    for seed in range(20):
        variant: dict[str, Any] = {**data, "params": {}, "variant_seed": seed}
        prepare(html, variant)
        selected.add(variant["params"][audio_player.PARAMS_KEY]["random"]["file_name"])

    assert len(selected) > 1


def test_discovery_directory_without_audio_has_clear_error(
    data: dict[str, Any],
) -> None:
    write_media(data, "empty/clip.mp4")

    with pytest.raises(ValueError, match="No supported audio files"):
        prepare(
            '<pl-audio-player source-directory="empty" '
            'player-name="empty"></pl-audio-player>',
            data,
        )


@pytest.mark.parametrize(
    "path", ["../secret.wav", "/absolute.wav", "nested/../../secret.wav"]
)
def test_path_traversal_is_rejected(data: dict[str, Any], path: str) -> None:
    with pytest.raises(ValueError, match="stay inside"):
        prepare(
            f'<pl-audio-player file-name="{path}" player-name="path"></pl-audio-player>',
            data,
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
            '<pl-audio-player source-directory="clips" '
            'player-name="escape"></pl-audio-player>',
            data,
        )


@pytest.mark.parametrize(
    ("html", "message"),
    [
        ("<pl-audio-player></pl-audio-player>", "Provide exactly one"),
        (
            '<pl-audio-player file-name="clip.wav" url="https://example.test/clip.wav"></pl-audio-player>',
            "cannot be combined",
        ),
        (
            '<pl-audio-player file-name="clip.wav" max-plays="0"></pl-audio-player>',
            "at least 1",
        ),
        (
            '<pl-audio-player url="ftp://media.example.test/clip.mp3"></pl-audio-player>',
            "absolute HTTP",
        ),
    ],
)
def test_invalid_configurations_are_rejected(
    data: dict[str, Any], html: str, message: str
) -> None:
    write_media(data, "clip.wav")

    with pytest.raises(ValueError, match=message):
        prepare(html, data)


def test_duplicate_explicit_player_name_is_rejected(data: dict[str, Any]) -> None:
    write_media(data, "clip.wav")
    html = '<pl-audio-player file-name="clip.wav" player-name="same"></pl-audio-player>'

    prepare(html, data)
    with pytest.raises(ValueError, match="Duplicate player-name"):
        prepare(html, data)


def test_automatic_names_are_stable_and_shared_by_render_and_parse(
    data: dict[str, Any],
) -> None:
    write_media(data, "clips/clip.wav")
    html = '<pl-audio-player file-name="clips/clip.wav"></pl-audio-player>'
    prepare(html, data)
    (name,) = data["params"][audio_player.PARAMS_KEY]
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}{name}"
    data["raw_submitted_answers"] = {count_name: "2"}
    data["submitted_answers"] = {count_name: "2", "answer": "kept"}
    document = lxml.html.fragment_fromstring(render(html, data))
    count_input = document.xpath(".//input[@type='hidden']")[0]
    assert count_input.attrib["name"] == count_name
    assert count_input.attrib["value"] == "2"
    parse(html, data)
    assert data["submitted_answers"] == {"answer": "kept"}

    variant: dict[str, Any] = {**data, "params": {}, "variant_seed": 54321}
    prepare(html.replace("></", ' label="New label"></'), variant)
    assert list(variant["params"][audio_player.PARAMS_KEY]) == [name]
    with pytest.raises(ValueError, match="distinct player-name"):
        prepare(html, data)


def test_automatic_names_distinguish_sources_and_local_directories(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    write_media(data, "other.wav")
    write_media(data, "clip.wav", course=True)
    for source in (
        'file-name="clip.wav"',
        'file-name="other.wav"',
        'file-name="clip.wav" directory="clientFilesCourse"',
        'source-directory="."',
        'url="https://example.test/clip.wav"',
    ):
        prepare(f"<pl-audio-player {source}></pl-audio-player>", data)
    assert len(data["params"][audio_player.PARAMS_KEY]) == 5


@pytest.mark.parametrize("label", ["   ", "Recording &lt;one&gt; &amp; two"])
def test_label_names_custom_and_native_controls(
    data: dict[str, Any], label: str
) -> None:
    write_media(data, "clip.wav")
    html = f'<pl-audio-player file-name="clip.wav" label="{label}"></pl-audio-player>'
    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))
    controls = document.xpath(".//div[@role='group']")[0]
    audio = document.xpath(".//audio")[0]
    if label.strip():
        label_id = controls.attrib["aria-labelledby"]
        assert audio.attrib["aria-labelledby"] == label_id
        visible_label = document.xpath(f".//p[@id='{label_id}']")[0]
        assert visible_label.text == "Recording <one> & two"
        assert len(visible_label) == 0
    else:
        assert controls.attrib["aria-label"] == "Audio playback controls"
        assert audio.attrib["aria-label"] == "Audio playback controls"
        assert "aria-labelledby" not in controls.attrib


def test_render_without_variant_id_never_falls_back_to_variant_seed(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    html = '<pl-audio-player file-name="clip.wav"></pl-audio-player>'
    prepare(html, data)
    document = lxml.html.fragment_fromstring(render(html, data))
    config = json.loads(document.attrib["data-pl-audio-player-config"])
    assert config["variantId"] == "99"
    assert (
        str(data["variant_seed"]) not in document.attrib["data-pl-audio-player-config"]
    )
    del data["options"]["variant_id"]
    document = lxml.html.fragment_fromstring(render(html, data))
    config = json.loads(document.attrib["data-pl-audio-player-config"])
    assert config["variantId"] is None
    assert (
        str(data["variant_seed"]) not in document.attrib["data-pl-audio-player-config"]
    )


def test_player_is_unrestricted_in_manual_grading_view(data: dict[str, Any]) -> None:
    write_media(data, "clip.wav")
    html = (
        '<pl-audio-player file-name="clip.wav" player-name="grading" max-plays="1" '
        'allow-pause="false" allow-seeking="false"></pl-audio-player>'
    )
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}grading"
    data["raw_submitted_answers"] = {count_name: "1"}
    prepare(html, data)
    data["manual_grading"] = True

    document = lxml.html.fragment_fromstring(render(html, data))
    config = json.loads(document.attrib["data-pl-audio-player-config"])

    assert config["allowPause"] is True
    assert config["allowSeeking"] is True
    assert config["maxPlays"] is None
    grading_count = document.xpath(
        ".//span[contains(@class, 'pl-audio-player-grading-play-count')]"
    )[0]
    assert grading_count.text_content() == "Student played this audio 1 time."


def test_ai_grading_does_not_invent_a_student_playback_count(
    data: dict[str, Any],
) -> None:
    html = '<pl-audio-player url="https://example.test/clip.wav"></pl-audio-player>'
    prepare(html, data)
    data["manual_grading"] = True
    data["ai_grading"] = True
    data["raw_submitted_answers"] = {}

    document = lxml.html.fragment_fromstring(render(html, data))

    assert "Student played this audio" not in document.text_content()


@pytest.mark.parametrize(
    ("attributes", "expected"),
    [
        ("", True),
        ('max-plays="2"', False),
        ('max-plays="2" allow-seeking="true"', True),
    ],
)
def test_allow_seeking_defaults_to_unlimited_playback(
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
