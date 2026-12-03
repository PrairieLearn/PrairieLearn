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
        "answers_names": {},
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
        '<pl-audio-player file-name="./clips//../clips/./hello world.wav" '
        'player-name="hello"></pl-audio-player>'
    )

    render_options = data["options"]
    data["options"] = {
        "client_files_question_path": render_options["client_files_question_path"],
        "client_files_course_path": render_options["client_files_course_path"],
    }
    prepare(html, data)
    data["options"] = render_options
    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//audio")[0].attrib["src"] == (
        "/q/7/clientFilesQuestion/clips/hello%20world.wav"
    )
    audio = document.xpath(".//audio")[0]
    assert "controls" not in audio.attrib
    assert "hidden" in audio.attrib


@pytest.mark.parametrize("source_kind", ["question", "course", "url"])
def test_explicit_sources_render_in_variants_prepared_before_the_element_existed(
    data: dict[str, Any], source_kind: str
) -> None:
    file_name = "clips/prompt.WAV"
    if source_kind == "url":
        attribute = f'url="https://cdn.example.test/{file_name}"'
        expected_url = f"https://cdn.example.test/{file_name}"
    else:
        course = source_kind == "course"
        write_media(data, file_name, course=course)
        directory = "clientFilesCourse" if course else "clientFilesQuestion"
        attribute = f'file-name="./{file_name}" directory="{directory}"'
        option = "client_files_course_url" if course else "client_files_question_url"
        expected_url = f"{data['options'][option]}/{file_name}"
    html = f'<pl-audio-player {attribute} player-name="prompt"></pl-audio-player>'

    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//audio")[0].attrib["src"] == expected_url


@pytest.mark.parametrize("source_kind", ["question", "course", "url"])
def test_source_corrections_apply_to_existing_variants(
    data: dict[str, Any], source_kind: str
) -> None:
    original = write_media(data, "original.wav")
    prepare(
        '<pl-audio-player file-name="original.wav" player-name="prompt"></pl-audio-player>',
        data,
    )
    # Older variants can still contain a source cached during preparation.
    data["params"]["_pl_audio_player"] = {
        "prompt": {
            "directory": "clientFilesQuestion",
            "file_name": "original.wav",
        }
    }
    original.unlink()
    if source_kind == "url":
        attribute = 'url="https://cdn.example.test/corrected.wav"'
        expected_url = "https://cdn.example.test/corrected.wav"
    else:
        course = source_kind == "course"
        write_media(data, "corrected.wav", course=course)
        directory = "clientFilesCourse" if course else "clientFilesQuestion"
        attribute = f'file-name="corrected.wav" directory="{directory}"'
        option = "client_files_course_url" if course else "client_files_question_url"
        expected_url = f"{data['options'][option]}/corrected.wav"
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}prompt"
    data["raw_submitted_answers"] = {count_name: "1"}

    document = lxml.html.fragment_fromstring(
        render(
            f'<pl-audio-player {attribute} player-name="prompt"></pl-audio-player>',
            data,
        )
    )

    assert document.xpath(".//audio")[0].attrib["src"] == expected_url
    assert document.xpath(".//input[@type='hidden']")[0].attrib["value"] == "1"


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
    "url",
    [
        "https://cdn.example.test/clip.mp3/",
        "https://cdn.example.test/clip.mp3%2F",
        "https://cdn.example.test/playback?file=clip.mp3",
        "https://cdn.example.test/playback#clip.wav",
        "https://youtu.be/VIDEO_ID",
    ],
)
def test_url_requires_an_audio_suffix_on_the_final_path_segment(
    data: dict[str, Any], url: str
) -> None:
    html = f'<pl-audio-player url="{url}" player-name="endpoint"></pl-audio-player>'

    with pytest.raises(ValueError, match="Unsupported audio extension"):
        prepare(html, data)


@pytest.mark.parametrize(
    "path", ["./../secret.wav", "/absolute.wav", "nested/../../secret.wav"]
)
def test_path_traversal_is_rejected(data: dict[str, Any], path: str) -> None:
    with pytest.raises(ValueError, match="stay inside") as exc_info:
        prepare(
            f'<pl-audio-player file-name="{path}" player-name="prompt"></pl-audio-player>',
            data,
        )

    assert f'file-name "{path}"' in str(exc_info.value)
    assert 'directory "clientFilesQuestion"' in str(exc_info.value)


def test_local_file_rejects_symlink_escape(
    data: dict[str, Any], tmp_path: Path
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "clip.wav").write_bytes(b"outside")
    root = Path(data["options"]["client_files_course_path"])
    (root / "escape").symlink_to(outside, target_is_directory=True)

    with pytest.raises(ValueError, match="stay inside") as exc_info:
        prepare(
            '<pl-audio-player file-name="./escape/clip.wav" directory="clientFilesCourse" player-name="prompt"></pl-audio-player>',
            data,
        )

    assert 'file-name "./escape/clip.wav"' in str(exc_info.value)
    assert 'directory "clientFilesCourse"' in str(exc_info.value)


@pytest.mark.parametrize(
    ("html", "message"),
    [
        (
            '<pl-audio-player player-name="prompt"></pl-audio-player>',
            "Provide exactly one",
        ),
        (
            '<pl-audio-player file-name="clip.wav" url="https://example.test/clip.wav" player-name="prompt"></pl-audio-player>',
            "cannot be combined",
        ),
        (
            '<pl-audio-player file-name="clip.wav" max-plays="0" player-name="prompt"></pl-audio-player>',
            "at least 1",
        ),
        (
            '<pl-audio-player url="ftp://media.example.test/clip.mp3" player-name="prompt"></pl-audio-player>',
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


def test_player_name_identifies_metadata_and_must_be_unique(
    data: dict[str, Any],
) -> None:
    write_media(data, "clips/clip.wav")
    write_media(data, "clips/other.wav")
    html = '<pl-audio-player file-name="clips/clip.wav" player-name="prompt"></pl-audio-player>'
    prepare(html, data)
    (count_name,) = data["answers_names"]
    data["raw_submitted_answers"] = {count_name: "2"}
    data["submitted_answers"] = {count_name: "2", "answer": "kept"}
    document = lxml.html.fragment_fromstring(render(html, data))
    count_input = document.xpath(".//input[@type='hidden']")[0]
    assert count_input.attrib["name"] == count_name
    assert count_input.attrib["value"] == "2"
    parse(html, data)
    assert data["submitted_answers"] == {"answer": "kept"}

    with pytest.raises(KeyError, match='Duplicate "answers-name"'):
        prepare(html.replace("clips/clip.wav", "clips/other.wav"), data)


def test_players_with_the_same_source_have_independent_counts(
    data: dict[str, Any],
) -> None:
    write_media(data, "clip.wav")
    data["raw_submitted_answers"] = {
        f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}first": "1",
        f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}second": "2",
    }
    for name, count in (("first", "1"), ("second", "2")):
        html = f'<pl-audio-player file-name="clip.wav" player-name="{name}"></pl-audio-player>'
        prepare(html, data)
        document = lxml.html.fragment_fromstring(render(html, data))
        count_input = document.xpath(".//input[@type='hidden']")[0]
        assert (
            count_input.attrib["name"]
            == f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}{name}"
        )
        assert count_input.attrib["value"] == count


@pytest.mark.parametrize(
    ("count", "expected", "grading_count"),
    [
        ("0", "0", "Student used 0 plays."),
        ("2", "2", "Student used 2 plays."),
        ("invalid", "0", "Playback count unavailable"),
        ("-1", "0", "Playback count unavailable"),
        ("1_0", "0", "Playback count unavailable"),
        (1.5, "0", "Playback count unavailable"),
        pytest.param("9" * 5000, "0", "Playback count unavailable", id="overlong"),
    ],
)
def test_render_safely_restores_submitted_playback_count(
    data: dict[str, Any], count: str | float, expected: str, grading_count: str
) -> None:
    html = (
        '<pl-audio-player url="https://example.test/clip.wav" '
        'player-name="prompt"></pl-audio-player>'
    )
    count_name = f"{audio_player.PLAYBACK_COUNT_NAME_PREFIX}prompt"
    data["raw_submitted_answers"] = {count_name: count}
    prepare(html, data)

    document = lxml.html.fragment_fromstring(render(html, data))

    assert document.xpath(".//input[@type='hidden']")[0].attrib["value"] == expected

    data["manual_grading"] = True
    document = lxml.html.fragment_fromstring(render(html, data))

    assert (
        document.xpath(
            ".//span[contains(@class, 'pl-audio-player-grading-play-count')]"
        )[0].text_content()
        == grading_count
    )


@pytest.mark.parametrize("label", ["   ", "Recording &lt;one&gt; &amp; two"])
def test_label_names_custom_and_native_controls(
    data: dict[str, Any], label: str
) -> None:
    write_media(data, "clip.wav")
    html = f'<pl-audio-player file-name="clip.wav" label="{label}" player-name="prompt"></pl-audio-player>'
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
    html = (
        '<pl-audio-player file-name="clip.wav" player-name="prompt"></pl-audio-player>'
    )
    prepare(html, data)
    del data["options"]["variant_id"]

    document = lxml.html.fragment_fromstring(render(html, data))

    config = json.loads(document.attrib["data-pl-audio-player-config"])
    assert config["variantId"] is None
    assert (
        str(data["variant_seed"]) not in document.attrib["data-pl-audio-player-config"]
    )


@pytest.mark.parametrize(
    ("attributes", "expected_count"),
    [
        ('max-plays="1"', "Student used 1 of 1 play."),
        ('max-plays="3"', "Student used 1 of 3 plays."),
        ("", "Student used 1 play."),
    ],
)
def test_player_is_unrestricted_in_manual_grading_view(
    data: dict[str, Any], attributes: str, expected_count: str
) -> None:
    write_media(data, "clip.wav")
    html = (
        f'<pl-audio-player file-name="clip.wav" player-name="grading" {attributes} '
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
    assert not document.xpath(
        ".//span[contains(@class, 'pl-audio-player-playback-limit')]"
    )
    grading_count = document.xpath(
        ".//span[contains(@class, 'pl-audio-player-grading-play-count')]"
    )[0]
    assert grading_count.text_content() == expected_count


def test_ai_grading_does_not_invent_a_student_playback_count(
    data: dict[str, Any],
) -> None:
    html = '<pl-audio-player url="https://example.test/clip.wav" player-name="prompt"></pl-audio-player>'
    prepare(html, data)
    data["manual_grading"] = True
    data["ai_grading"] = True
    data["raw_submitted_answers"] = {}

    document = lxml.html.fragment_fromstring(render(html, data))

    assert not document.xpath(
        ".//span[contains(@class, 'pl-audio-player-grading-play-count')]"
    )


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
