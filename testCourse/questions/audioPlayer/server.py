from pathlib import Path
from typing import Any


def file(data: dict[str, Any]) -> bytes | None:
    if data["filename"] == "generated.wav":
        return (
            Path(data["options"]["client_files_question_path"]) / "playback-test.wav"
        ).read_bytes()
