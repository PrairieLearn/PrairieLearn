from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from enum import Enum
from pathlib import Path, PurePosixPath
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

MIME_TYPES = {
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".oga": "audio/ogg",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
}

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


def _player_name(element: lxml.html.HtmlElement) -> str:
    return pl.get_string_attrib(element, "player-name")


def _playback_count_name(player_name: str) -> str:
    return f"{PLAYBACK_COUNT_NAME_PREFIX}{player_name}"


def _submitted_playback_count(data: pl.QuestionData, player_name: str) -> int:
    raw_submitted_answers = data.get("raw_submitted_answers", {})
    if not isinstance(raw_submitted_answers, dict):
        return 0
    value = raw_submitted_answers.get(_playback_count_name(player_name))
    if not isinstance(value, str) or re.fullmatch(r"\d+", value) is None:
        return 0
    return int(value)


def _relative_path(
    value: str, *, attribute: str, allow_dot: bool = False
) -> PurePosixPath:
    if not value or "\\" in value or "\0" in value:
        raise ValueError(f"{attribute} must be a nonempty POSIX relative path.")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(
            f"{attribute} must stay inside the selected client-files directory."
        )
    if value != path.as_posix() or (not allow_dot and value == "."):
        raise ValueError(f"{attribute} must be a normalized POSIX relative path.")
    return path


def _root(data: pl.QuestionData, directory: Directory) -> Path:
    return Path(data["options"][DIRECTORY_PATH_OPTIONS[directory]]).resolve()


def _resolve_within(root: Path, relative: PurePosixPath, *, attribute: str) -> Path:
    candidate = root.joinpath(*relative.parts).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ValueError(
            f"{attribute} resolves outside the selected client-files directory."
        ) from exc
    return candidate


def _parse_extensions(element: lxml.html.HtmlElement) -> frozenset[str] | None:
    raw = pl.get_string_attrib(element, "extensions", None)
    if raw is None:
        return None

    values = []
    for item in raw.split(","):
        extension = item.strip().lower()
        if not extension:
            raise ValueError(
                "extensions must be a comma-separated list without empty entries."
            )
        if not extension.startswith("."):
            extension = f".{extension}"
        values.append(extension)

    return frozenset(values)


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


def _allow_control(
    element: lxml.html.HtmlElement, attribute: str, max_plays: int | None
) -> bool:
    value = pl.get_string_attrib(element, attribute, "auto")
    if value == "auto":
        return max_plays is None
    if value == "true":
        return True
    if value == "false":
        return False
    raise ValueError(
        f'Invalid {attribute} value "{value}"; expected one of: auto, true, false.'
    )


@dataclass(frozen=True, kw_only=True, slots=True)
class Config:
    """Validated element configuration shared by prepare and render."""

    allow_muting: bool
    allow_overlapping_playback: bool
    allow_pause: bool
    allow_seeking: bool
    directory: Directory
    extensions: frozenset[str] | None
    file_name: str | None
    max_plays: int | None
    player_name: str
    randomize: bool
    show_remaining: bool
    source_directory: str | None
    url: str | None

    def __post_init__(self) -> None:
        """Enforce source combinations and playback limits after parsing attributes."""
        if self.max_plays is not None and self.max_plays < 1:
            raise ValueError("max-plays must be at least 1 when provided.")
        if self.extensions is not None:
            if not self.extensions:
                raise ValueError("extensions must contain at least one entry.")
            unsupported = self.extensions - AUDIO_EXTENSIONS
            if unsupported:
                joined = ", ".join(sorted(unsupported))
                raise ValueError(f"Unsupported audio extensions: {joined}.")

        if self.file_name is not None:
            if (
                self.source_directory is not None
                or self.url is not None
                or self.randomize
                or self.extensions is not None
            ):
                raise ValueError(
                    "file-name cannot be combined with url, source-directory, "
                    "randomize=true, or extensions."
                )
            _relative_path(self.file_name, attribute="file-name")
            _validate_audio_extension(
                PurePosixPath(self.file_name).suffix.lower(),
                attribute="file-name",
                value=self.file_name,
            )
        elif self.url is not None:
            if (
                self.source_directory is not None
                or self.randomize
                or self.extensions is not None
            ):
                raise ValueError(
                    "url cannot be combined with source-directory, randomize=true, "
                    "or extensions."
                )
            _validate_url(self.url)
        else:
            if not self.randomize or self.source_directory is None:
                raise ValueError(
                    "Provide file-name or url, or set both source-directory and "
                    "randomize=true."
                )
            _relative_path(
                self.source_directory, attribute="source-directory", allow_dot=True
            )

    @classmethod
    def from_element(cls, element: lxml.html.HtmlElement) -> Config:
        url = pl.get_string_attrib(element, "url", None)
        directory = _directory(element)
        max_plays = _max_plays(element)
        return cls(
            allow_muting=_allow_control(element, "allow-muting", max_plays),
            allow_overlapping_playback=pl.get_boolean_attrib(
                element, "allow-overlapping-playback", False
            ),
            allow_pause=pl.get_boolean_attrib(element, "allow-pause", True),
            allow_seeking=_allow_control(element, "allow-seeking", max_plays),
            directory=directory,
            extensions=_parse_extensions(element),
            file_name=pl.get_string_attrib(element, "file-name", None),
            max_plays=max_plays,
            player_name=_player_name(element),
            randomize=pl.get_boolean_attrib(element, "randomize", False),
            show_remaining=pl.get_boolean_attrib(element, "show-remaining", True),
            source_directory=pl.get_string_attrib(element, "source-directory", None),
            url=url,
        )

    @property
    def discovery_extensions(self) -> frozenset[str]:
        return self.extensions or AUDIO_EXTENSIONS

    def to_client_dict(self, variant_id: str) -> dict[str, bool | int | str | None]:
        return {
            "allowMuting": self.allow_muting,
            "allowOverlappingPlayback": self.allow_overlapping_playback,
            "allowPause": self.allow_pause,
            "allowSeeking": self.allow_seeking,
            "maxPlays": self.max_plays,
            "playerName": self.player_name,
            "showRemaining": self.show_remaining,
            "variantId": variant_id,
        }


def _select_file(
    config: Config,
    data: pl.QuestionData,
) -> str:
    if config.file_name is not None:
        relative = _relative_path(config.file_name, attribute="file-name")
        path = _resolve_within(
            _root(data, config.directory), relative, attribute="file-name"
        )
        if not path.is_file():
            raise FileNotFoundError(
                f'File "{config.file_name}" not found in directory '
                f'"{config.directory.value}".'
            )
        return relative.as_posix()

    assert config.source_directory is not None
    relative_directory = _relative_path(
        config.source_directory, attribute="source-directory", allow_dot=True
    )
    root = _root(data, config.directory)
    discovery_path = _resolve_within(
        root, relative_directory, attribute="source-directory"
    )
    if not discovery_path.is_dir():
        raise FileNotFoundError(
            f'Directory "{config.source_directory}" not found in '
            f'"{config.directory.value}".'
        )

    extensions = config.discovery_extensions
    candidates = []
    for path in discovery_path.iterdir():
        if not path.is_file() or path.suffix.lower() not in extensions:
            continue
        try:
            path.resolve().relative_to(root)
        except ValueError as exc:
            raise ValueError(
                f'Discovered file "{path.name}" resolves outside the selected '
                "client-files directory."
            ) from exc
        candidates.append(path.relative_to(root).as_posix())
    candidates.sort()
    if not candidates:
        raise ValueError(
            f"No supported audio files found in "
            f'"{config.directory.value}/{config.source_directory}".'
        )

    seed = ":".join([
        str(data["variant_seed"]),
        config.player_name,
        config.directory.value,
        config.source_directory,
        *candidates,
    ])
    digest = hashlib.sha256(seed.encode()).digest()
    return candidates[int.from_bytes(digest[:8], "big") % len(candidates)]


def _state(data: pl.QuestionData) -> dict[str, dict[str, str]]:
    value = data["params"].setdefault(PARAMS_KEY, {})
    if not isinstance(value, dict):
        raise TypeError(f'data["params"]["{PARAMS_KEY}"] must be an object.')
    return value


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = _element(element_html)
    pl.validate_element(element, SCHEMA_PATH)
    config = Config.from_element(element)

    state = _state(data)
    if config.player_name in state:
        raise ValueError(
            f'Duplicate player-name "{config.player_name}". '
            "Each pl-audio-player needs a unique name."
        )

    if config.url is not None:
        state[config.player_name] = {"url": config.url}
    else:
        file_name = _select_file(config, data)
        state[config.player_name] = {
            "directory": config.directory.value,
            "file_name": file_name,
        }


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
    if not isinstance(state, dict) or config.player_name not in state:
        raise ValueError(
            f'No prepared audio selection exists for player-name "{config.player_name}". '
            "Regenerate the question variant."
        )
    selection = state[config.player_name]
    if "url" in selection:
        src = selection["url"]
        extension = _url_extension(src)
    else:
        directory = Directory(selection["directory"])
        file_name = selection["file_name"]
        base_url = str(data["options"][DIRECTORY_URL_OPTIONS[directory]]).rstrip("/")
        src = f"{base_url}/{_url_path(file_name)}"
        extension = PurePosixPath(file_name).suffix.lower()
    dom_id = pl.get_uuid()
    variant_id = str(data["options"].get("variant_id", data["variant_seed"]))
    client_config = config.to_client_dict(variant_id)
    client_config["externalAudio"] = "url" in selection
    if data["manual_grading"]:
        client_config.update({
            "allowMuting": True,
            "allowOverlappingPlayback": True,
            "allowPause": True,
            "allowSeeking": True,
            "maxPlays": None,
            "showRemaining": False,
        })

    plays_used = _submitted_playback_count(data, config.player_name)
    params = {
        "config_json": json.dumps(client_config, separators=(",", ":")),
        "dom_id": dom_id,
        "grading_play_count": (
            f"Student played this audio {plays_used} "
            f"{'time' if plays_used == 1 else 'times'}."
            if data["manual_grading"]
            else None
        ),
        "limited_playback": client_config["maxPlays"] is not None,
        "mime_type": MIME_TYPES.get(extension),
        "playback_count_name": _playback_count_name(config.player_name),
        "plays_used": plays_used,
        "show_remaining": client_config["showRemaining"],
        "src": src,
    }
    template = (
        Path(__file__).with_name("pl-audio-player.mustache").read_text(encoding="utf-8")
    )
    return chevron.render(template, params).strip()
