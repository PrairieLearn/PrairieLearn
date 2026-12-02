from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from enum import Enum
from pathlib import Path, PurePosixPath
from sys import get_int_max_str_digits
from urllib.parse import quote, unquote, urlsplit

import chevron
import lxml.html
import prairielearn as pl


class Directory(Enum):
    CLIENT_FILES_QUESTION = "clientFilesQuestion"
    CLIENT_FILES_COURSE = "clientFilesCourse"


DIRECTORY_PATH_OPTIONS = {
    Directory.CLIENT_FILES_QUESTION: "client_files_question_path",
    Directory.CLIENT_FILES_COURSE: "client_files_course_path",
}

DIRECTORY_URL_OPTIONS = {
    Directory.CLIENT_FILES_QUESTION: "client_files_question_url",
    Directory.CLIENT_FILES_COURSE: "client_files_course_url",
}

AUDIO_EXTENSIONS = frozenset({".aac", ".flac", ".m4a", ".mp3", ".oga", ".ogg", ".wav"})

PARAMS_KEY = "_pl_audio_player"
PLAYBACK_COUNT_NAME_PREFIX = "_pl_audio_player_plays_"
SCHEMA_PATH = Path(__file__).parent / "schemas" / "pl-audio-player.json"


def _element(element_html: str | bytes) -> lxml.html.HtmlElement:
    return lxml.html.fragment_fromstring(element_html)


def _directory(element: lxml.html.HtmlElement) -> Directory:
    value = pl.get_string_attrib(
        element, "directory", Directory.CLIENT_FILES_QUESTION.value
    )
    try:
        return Directory(value)
    except ValueError as exc:
        choices = ", ".join(item.value for item in Directory)
        raise ValueError(
            f'Invalid directory "{value}"; expected one of: {choices}.'
        ) from exc


def _player_name(element: lxml.html.HtmlElement, directory: Directory) -> str:
    name = pl.get_string_attrib(element, "player-name", None)
    if name is not None:
        return name
    for attribute in ("file-name", "url"):
        if pl.has_attrib(element, attribute):
            identity = [attribute, pl.get_string_attrib(element, attribute)]
            if attribute != "url":
                identity.append(directory.value)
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


def _relative_path(
    value: str, *, attribute: str, directory: Directory
) -> PurePosixPath:
    if not value or "\\" in value or "\0" in value:
        raise ValueError(f"{attribute} must be a nonempty POSIX relative path.")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(
            f'{attribute} "{value}" must stay inside directory "{directory.value}". '
            'Absolute paths and ".." components are not allowed.'
        )
    if not path.parts:
        raise ValueError(f"{attribute} must name a file.")
    return path


def _root(data: pl.QuestionData, directory: Directory) -> Path:
    return Path(data["options"][DIRECTORY_PATH_OPTIONS[directory]]).resolve()


def _resolve_within(
    root: Path, relative: PurePosixPath, *, attribute: str, directory: Directory
) -> Path:
    candidate = (root / relative).resolve()
    if not candidate.is_relative_to(root):
        raise ValueError(
            f'{attribute} "{relative.as_posix()}" resolves outside directory '
            f'"{directory.value}".'
        )
    return candidate


def _validate_audio_extension(extension: str, *, attribute: str, value: str) -> None:
    if extension not in AUDIO_EXTENSIONS:
        raise ValueError(
            f'Unsupported audio extension "{extension or "(none)"}" in {attribute} '
            f'"{value}". Use a supported audio file extension.'
        )


def _validate_url(url: str) -> None:
    if not url or any(character.isspace() for character in url) or "\0" in url:
        raise ValueError("url must be a nonempty, properly escaped HTTP(S) URL.")

    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
    except ValueError as exc:
        raise ValueError("url must be a valid absolute HTTP(S) URL.") from exc
    if parsed.scheme not in {"http", "https"} or hostname is None:
        raise ValueError("url must be a valid absolute HTTP(S) URL.")
    hostname = hostname.lower().rstrip(".")
    if any(
        hostname == domain or hostname.endswith(f".{domain}")
        for domain in ("youtube.com", "youtube-nocookie.com", "youtu.be")
    ):
        raise ValueError("YouTube URLs are not supported; use a direct audio URL.")
    _validate_audio_extension(_url_extension(url), attribute="url", value=url)


def _url_extension(url: str) -> str:
    file_name = unquote(urlsplit(url).path).rsplit("/", 1)[-1]
    return PurePosixPath(file_name).suffix.lower()


def _max_plays(element: lxml.html.HtmlElement) -> int | None:
    if not pl.has_attrib(element, "max-plays"):
        return None
    return pl.get_integer_attrib(element, "max-plays")


@dataclass(frozen=True, kw_only=True, slots=True)
class Config:
    """Validated element configuration shared by prepare and render."""

    allow_pause: bool
    allow_seeking: bool
    directory: Directory
    file_name: str | None
    label: str
    max_plays: int | None
    player_name: str
    url: str | None

    def __post_init__(self) -> None:
        """Enforce source combinations and playback limits after parsing attributes."""
        if self.max_plays is not None and self.max_plays < 1:
            raise ValueError("max-plays must be at least 1 when provided.")
        if (self.file_name is None) == (self.url is None):
            raise ValueError(
                "Provide exactly one of file-name or url; "
                "these attributes cannot be combined."
            )

        if self.file_name is not None:
            _relative_path(
                self.file_name, attribute="file-name", directory=self.directory
            )
            _validate_audio_extension(
                PurePosixPath(self.file_name).suffix.lower(),
                attribute="file-name",
                value=self.file_name,
            )
        elif self.url is not None:
            _validate_url(self.url)

    @classmethod
    def from_element(cls, element: lxml.html.HtmlElement) -> Config:
        directory = _directory(element)
        max_plays = _max_plays(element)
        return cls(
            allow_pause=pl.get_boolean_attrib(element, "allow-pause", True),
            allow_seeking=pl.get_boolean_attrib(
                element, "allow-seeking", max_plays is None
            ),
            directory=directory,
            file_name=pl.get_string_attrib(element, "file-name", None),
            label=pl.get_string_attrib(element, "label", "").strip(),
            max_plays=max_plays,
            player_name=_player_name(element, directory),
            url=pl.get_string_attrib(element, "url", None),
        )

    def to_client_dict(
        self, variant_id: str | None
    ) -> dict[str, bool | int | str | None]:
        return {
            "allowPause": self.allow_pause,
            "allowSeeking": self.allow_seeking,
            "maxPlays": self.max_plays,
            "playerName": self.player_name,
            "variantId": variant_id,
        }


def _source(
    config: Config,
    data: pl.QuestionData,
) -> dict[str, str]:
    if config.url is not None:
        return {"url": config.url}

    assert config.file_name is not None
    relative = _relative_path(
        config.file_name, attribute="file-name", directory=config.directory
    )
    path = _resolve_within(
        _root(data, config.directory),
        relative,
        attribute="file-name",
        directory=config.directory,
    )
    if not path.is_file():
        raise FileNotFoundError(
            f'File "{config.file_name}" not found in directory '
            f'"{config.directory.value}".'
        )
    return {"directory": config.directory.value, "file_name": relative.as_posix()}


def _state(data: pl.QuestionData) -> dict[str, dict[str, str]]:
    value = data["params"].setdefault(PARAMS_KEY, {})
    if not isinstance(value, dict):
        raise TypeError(f'data["params"]["{PARAMS_KEY}"] must be an object.')
    return value


def _plays(p: int) -> str:
    """Format and pluralize 'p plays'"""
    return f"{p} play{'s' if p != 1 else ''}"


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = _element(element_html)
    pl.validate_element(element, SCHEMA_PATH)
    config = Config.from_element(element)

    state = _state(data)
    if config.player_name in state:
        raise ValueError(
            f'Duplicate player-name "{config.player_name}". '
            "Set distinct player-name values when multiple players use the same source."
        )

    state[config.player_name] = _source(config, data)


def parse(element_html: str, data: pl.QuestionData) -> None:
    element = _element(element_html)
    config = Config.from_element(element)
    # Preserve the count in raw submission metadata without exposing it as a
    # gradable answer.
    data["submitted_answers"].pop(_playback_count_name(config.player_name), None)


def _url_path(file_name: str) -> str:
    return "/".join(quote(part, safe="") for part in PurePosixPath(file_name).parts)


def render(element_html: str, data: pl.QuestionData) -> str:
    if data["panel"] != "question":
        return ""

    element = _element(element_html)
    config = Config.from_element(element)
    state = data["params"].get(PARAMS_KEY, {})
    selection = state.get(config.player_name) if isinstance(state, dict) else None
    # Existing variants are not prepared again when the question HTML changes.
    if selection is None:
        selection = _source(config, data)
    if "url" in selection:
        src = selection["url"]
    else:
        directory = Directory(selection["directory"])
        file_name = selection["file_name"]
        base_url = str(data["options"][DIRECTORY_URL_OPTIONS[directory]]).rstrip("/")
        src = f"{base_url}/{_url_path(file_name)}"
    dom_id = pl.get_uuid()
    variant_id = data["options"].get("variant_id")
    client_config = config.to_client_dict(
        str(variant_id) if variant_id is not None else None
    )
    client_config["externalAudio"] = "url" in selection
    if data["manual_grading"]:
        client_config.update({
            "allowPause": True,
            "allowSeeking": True,
            "maxPlays": None,
        })

    plays_used = _submitted_playback_count(data, config.player_name)
    grading_play_count = None
    if data["manual_grading"] and not data["ai_grading"]:
        if plays_used is None:
            grading_play_count = "Playback count unavailable"
        elif config.max_plays is not None:
            grading_play_count = (
                f"Student used {plays_used} of {_plays(config.max_plays)}."
            )
        else:
            grading_play_count = f"Student used {_plays(plays_used)}."
    params = {
        "config_json": json.dumps(client_config, separators=(",", ":")),
        "dom_id": dom_id,
        "label": config.label,
        "grading_play_count": grading_play_count,
        "limited_playback": client_config["maxPlays"] is not None,
        "playback_count_name": _playback_count_name(config.player_name),
        "plays_used": plays_used if plays_used is not None else 0,
        "src": src,
    }
    template = (
        Path(__file__).with_name("pl-audio-player.mustache").read_text(encoding="utf-8")
    )
    return chevron.render(template, params).strip()
