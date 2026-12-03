from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path, PurePosixPath
from sys import get_int_max_str_digits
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


def _player_name(element: lxml.html.HtmlElement, directory: str) -> str:
    name = pl.get_string_attrib(element, "player-name", None)
    if name is not None:
        return name
    for attribute in ("file-name", "url"):
        if pl.has_attrib(element, attribute):
            identity = [attribute, pl.get_string_attrib(element, attribute)]
            if attribute != "url":
                identity.append(directory)
            digest = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
            return f"audio-{digest}"
    raise ValueError("Provide exactly one of file-name or url.")


def _playback_count_name(player_name: str) -> str:
    return f"{PLAYBACK_COUNT_NAME_PREFIX}{player_name}"


def _submitted_playback_count(data: pl.QuestionData, player_name: str) -> int | None:
    raw_submitted_answers = data.get("raw_submitted_answers", {})
    if not isinstance(raw_submitted_answers, dict):
        return None
    value = raw_submitted_answers.get(_playback_count_name(player_name), "0")
    if not isinstance(value, str) or re.fullmatch(r"\d+", value) is None:
        return None
    max_digits = get_int_max_str_digits()
    if max_digits and len(value) > max_digits:
        return None
    return int(value)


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

    if url is not None:
        if not url or any(character.isspace() for character in url) or "\0" in url:
            raise ValueError("url must be a nonempty, properly escaped HTTP(S) URL.")
        try:
            parsed = urlsplit(url)
            hostname = parsed.hostname
        except ValueError as exc:
            raise ValueError("url must be a valid absolute HTTP(S) URL.") from exc
        if parsed.scheme not in {"http", "https"} or hostname is None:
            raise ValueError("url must be a valid absolute HTTP(S) URL.")
        url_file_name = unquote(parsed.path).rsplit("/", 1)[-1]
        _validate_audio_extension(
            PurePosixPath(url_file_name).suffix.lower(), attribute="url", value=url
        )
        return url

    assert file_name is not None
    if not file_name or "\\" in file_name or "\0" in file_name:
        raise ValueError("file-name must be a nonempty POSIX relative path.")
    relative = PurePosixPath(file_name)
    if relative.is_absolute() or ".." in relative.parts:
        raise ValueError(
            f'file-name "{file_name}" must stay inside directory "{directory}". '
            'Absolute paths and ".." components are not allowed.'
        )
    if not relative.parts:
        raise ValueError("file-name must name a file.")
    _validate_audio_extension(
        relative.suffix.lower(), attribute="file-name", value=file_name
    )
    root = Path(data["options"][DIRECTORY_PATH_OPTIONS[directory]]).resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root):
        raise ValueError(
            f'file-name "{relative.as_posix()}" resolves outside directory "{directory}".'
        )
    if not path.is_file():
        raise FileNotFoundError(
            f'File "{file_name}" not found in directory "{directory}".'
        )
    return relative.as_posix()


def _plays(p: int) -> str:
    """Format and pluralize 'p plays'"""
    return f"{p} play{'s' if p != 1 else ''}"


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    pl.validate_element(element, SCHEMA_PATH)
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    player_name = _player_name(element, directory)
    _max_plays(element)
    pl.check_answers_names(data, _playback_count_name(player_name))
    _audio_source(element, data, directory)


def parse(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    player_name = _player_name(element, directory)
    # Preserve the count in raw submission metadata without exposing it as a
    # gradable answer.
    data["submitted_answers"].pop(_playback_count_name(player_name), None)


def render(element_html: str, data: pl.QuestionData) -> str:
    if data["panel"] != "question":
        return ""

    element = lxml.html.fragment_fromstring(element_html)
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    player_name = _player_name(element, directory)
    source = _audio_source(element, data, directory)
    external_audio = pl.has_attrib(element, "url")
    if external_audio:
        src = source
    else:
        base_url = str(data["options"][DIRECTORY_URL_OPTIONS[directory]]).rstrip("/")
        src = f"{base_url}/{quote(source)}"
    max_plays = _max_plays(element)
    dom_id = pl.get_uuid()
    variant_id = data["options"].get("variant_id")
    client_config: dict[str, bool | int | str | None] = {
        "allowPause": pl.get_boolean_attrib(element, "allow-pause", True),
        "allowSeeking": pl.get_boolean_attrib(
            element, "allow-seeking", max_plays is None
        ),
        "maxPlays": max_plays,
        "playerName": player_name,
        "variantId": str(variant_id) if variant_id is not None else None,
        "externalAudio": external_audio,
    }
    if data["manual_grading"]:
        client_config.update({
            "allowPause": True,
            "allowSeeking": True,
            "maxPlays": None,
        })

    plays_used = _submitted_playback_count(data, player_name)
    grading_play_count = None
    if data["manual_grading"] and not data["ai_grading"]:
        if plays_used is None:
            grading_play_count = "Playback count unavailable"
        elif max_plays is not None:
            grading_play_count = f"Student used {plays_used} of {_plays(max_plays)}."
        else:
            grading_play_count = f"Student used {_plays(plays_used)}."
    params = {
        "config_json": json.dumps(client_config, separators=(",", ":")),
        "dom_id": dom_id,
        "label": pl.get_string_attrib(element, "label", "").strip(),
        "grading_play_count": grading_play_count,
        "limited_playback": client_config["maxPlays"] is not None,
        "playback_count_name": _playback_count_name(player_name),
        "plays_used": plays_used if plays_used is not None else 0,
        "src": src,
    }
    template = (
        Path(__file__).with_name("pl-audio-player.mustache").read_text(encoding="utf-8")
    )
    return chevron.render(template, params).strip()
