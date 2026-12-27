import importlib
from pathlib import Path

import pytest

string_input = importlib.import_module("pl-string-input")


@pytest.mark.parametrize("multiline", ["false", "true"])
@pytest.mark.parametrize(
    ("answer", "show_raw"),
    [("plain", False), ("café & tea", False), (42, False), ("a\u200bb", True)],
)
def test_raw_correct_answer_popover(
    monkeypatch: pytest.MonkeyPatch, multiline: str, answer: str | int, show_raw: bool
) -> None:
    monkeypatch.chdir(Path(__file__).parent)
    output = string_input.render(
        f'<pl-string-input answers-name="s" multiline="{multiline}"></pl-string-input>',
        {
            "panel": "answer",
            "correct_answers": {"s": answer},
            "raw_submitted_answers": {},
            "partial_scores": {},
            "format_errors": {},
        },
    )

    assert ('data-bs-title="Raw string"' in output) is show_raw
    if show_raw:
        assert "U+200b" in output
