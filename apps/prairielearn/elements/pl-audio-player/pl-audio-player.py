from __future__ import annotations

import json
from pathlib import Path, PurePosixPath
from urllib.parse import quote, unquote, urlsplit

import chevron
import lxml.html
import prairielearn as pl

DIRECTORY_DEFAULT = "clientFilesQuestion"
DIRECTORY_PATH_OPTIONS = {
    "clientFilesQuestion": "client_files_question_path",
    "clientFilesCourse": "client_files_course_path",
}

DIRECTORY_URL_OPTIONS = {
    "clientFilesQuestion": "client_files_question_url",
    "clientFilesCourse": "client_files_course_url",
}

AUDIO_EXTENSIONS = frozenset({".aac", ".flac", ".m4a", ".mp3", ".oga", ".ogg", ".wav"})

PLAYBACK_COUNT_NAME_PREFIX = "_pl_audio_player_plays_"
SCHEMA_PATH = Path(__file__).parent / "schemas" / "pl-audio-player.json"


def _playback_count_name(player_name: str) -> str:
    return f"{PLAYBACK_COUNT_NAME_PREFIX}{player_name}"


def _submitted_playback_count(data: pl.QuestionData, player_name: str) -> int | None:
    value = data.get("raw_submitted_answers", {}).get(
        _playback_count_name(player_name), "0"
    )
    if not isinstance(value, str) or not value.isdecimal():
        return None
    try:
        return int(value)
    except ValueError:
        return None


def _validate_audio_extension(extension: str, *, attribute: str, value: str) -> None:
    if extension not in AUDIO_EXTENSIONS:
        raise ValueError(
            f'Unsupported audio extension "{extension or "(none)"}" in {attribute} '
            f'"{value}". Use a supported audio file extension.'
        )


def _max_plays(element: lxml.html.HtmlElement) -> int | None:
    max_plays = pl.get_integer_attrib(element, "max-plays", None)
    if max_plays is not None and max_plays < 1:
        raise ValueError("max-plays must be at least 1 when provided.")
    return max_plays


def _audio_source(
    element: lxml.html.HtmlElement, data: pl.QuestionData, directory: str
) -> str:
    if directory not in DIRECTORY_PATH_OPTIONS:
        choices = ", ".join(DIRECTORY_PATH_OPTIONS)
        raise ValueError(
            f'Invalid directory "{directory}"; expected one of: {choices}.'
        )

    file_name = pl.get_string_attrib(element, "file-name", None)
    url = pl.get_string_attrib(element, "url", None)
    if (file_name is None) == (url is None):
        raise ValueError(
            "Provide exactly one of file-name or url; "
            "these attributes cannot be combined."
        )

    dynamic_audio = pl.get_string_attrib(element, "type", "static") == "dynamic"
    if dynamic_audio:
        if pl.has_attrib(element, "directory"):
            raise ValueError('directory cannot be provided with type="dynamic".')
        if url is not None:
            raise ValueError('type="dynamic" requires file-name and cannot use url.')

    if url is not None:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or parsed.hostname is None:
            raise ValueError("url must be a valid absolute HTTP(S) URL.")
        url_file_name = unquote(parsed.path).rsplit("/", 1)[-1]
        _validate_audio_extension(
            PurePosixPath(url_file_name).suffix.lower(), attribute="url", value=url
        )
        return url

    assert file_name is not None
    _validate_audio_extension(
        PurePosixPath(file_name).suffix.lower(), attribute="file-name", value=file_name
    )
    if dynamic_audio:
        path = PurePosixPath(file_name)
        if (
            "\\" in file_name
            or "\0" in file_name
            or path.is_absolute()
            or ".." in path.parts
        ):
            raise ValueError(
                f'file-name "{file_name}" must stay inside the generated-file namespace.'
            )
        return path.as_posix()

    root = Path(data["options"][DIRECTORY_PATH_OPTIONS[directory]]).resolve()
    path = (root / file_name).resolve()
    if not path.is_relative_to(root):
        raise ValueError(
            f'file-name "{file_name}" must stay inside directory "{directory}".'
        )
    if not path.is_file():
        raise FileNotFoundError(
            f'File "{file_name}" not found in directory "{directory}".'
        )
    return path.relative_to(root).as_posix()


def _plays(p: int) -> str:
    """Format and pluralize 'p plays'"""
    return f"{p} play{'s' if p != 1 else ''}"


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    pl.validate_element(element, SCHEMA_PATH)
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    player_name = pl.get_string_attrib(element, "player-name")
    pl.check_answers_names(data, _playback_count_name(player_name))
    # validate the attributes needed to render
    _ = _max_plays(element)
    _ = _audio_source(element, data, directory)


def parse(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    player_name = pl.get_string_attrib(element, "player-name")
    # Preserve the count in raw submission metadata without exposing it as a
    # gradable answer.
    data["submitted_answers"].pop(_playback_count_name(player_name), None)


def render(element_html: str, data: pl.QuestionData) -> str:
    if data["panel"] != "question":
        return ""

    element = lxml.html.fragment_fromstring(element_html)
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    player_name = pl.get_string_attrib(element, "player-name")
    source = _audio_source(element, data, directory)
    dynamic_audio = pl.get_string_attrib(element, "type", "static") == "dynamic"
    if pl.has_attrib(element, "url"):
        src = source
    else:
        url_option = (
            "client_files_question_dynamic_url"
            if dynamic_audio
            else DIRECTORY_URL_OPTIONS[directory]
        )
        base_url = str(data["options"][url_option]).rstrip("/")
        src = f"{base_url}/{quote(source)}"
    configured_max_plays = _max_plays(element)
    max_plays = None if data["manual_grading"] else configured_max_plays
    allow_pause = data["manual_grading"] or pl.get_boolean_attrib(
        element, "allow-pause", True
    )
    allow_seeking = data["manual_grading"] or pl.get_boolean_attrib(
        element, "allow-seeking", max_plays is None
    )
    dom_id = pl.get_uuid()
    variant_id = data["options"].get("variant_id")
    client_config: dict[str, bool | int | str | None] = {
        "allowPause": allow_pause,
        "allowSeeking": allow_seeking,
        "dynamicAudio": dynamic_audio,
        "maxPlays": max_plays,
        "playerName": player_name,
        "variantId": str(variant_id) if variant_id is not None else None,
    }

    plays_used = _submitted_playback_count(data, player_name)
    grading_play_count = None
    if data["manual_grading"] and not data["ai_grading"]:
        if plays_used is None:
            grading_play_count = "Playback count unavailable"
        elif configured_max_plays is not None:
            grading_play_count = (
                f"Student used {plays_used} of {_plays(configured_max_plays)}."
            )
        else:
            grading_play_count = f"Student used {_plays(plays_used)}."
    params = {
        "config_json": json.dumps(client_config, separators=(",", ":")),
        "dom_id": dom_id,
        "dynamic_audio": dynamic_audio,
        "label": pl.get_string_attrib(element, "label", "").strip(),
        "grading_play_count": grading_play_count,
        "limited_playback": max_plays is not None,
        "playback_count_name": _playback_count_name(player_name),
        "plays_used": plays_used if plays_used is not None else 0,
        "src": src,
    }
    template = (
        Path(__file__).with_name("pl-audio-player.mustache").read_text(encoding="utf-8")
    )
    return chevron.render(template, params).strip()
