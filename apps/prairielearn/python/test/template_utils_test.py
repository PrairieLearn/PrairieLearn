import os
from pathlib import Path

import pytest
from prairielearn.internal.zygote_utils import (
    CORE_ELEMENTS_PATH,
    preparse_core_templates,
)
from prairielearn.template_utils import _template_cache, load_template, render_template


def test_load_template_reloads_changed_file(tmp_path: Path) -> None:
    path = tmp_path / "template.mustache"
    path.write_text("Hello {{name}}")
    first = load_template(path)
    assert load_template(path) is first

    path.write_text("Howdy {{name}}")
    stat = path.stat()
    # Force an mtime change even on filesystems with coarse timestamps.
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
    assert render_template(path, {"name": "<Ada>"}) == "Howdy &lt;Ada&gt;"


def test_relative_paths_in_different_directories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("a", "b"):
        (tmp_path / name).mkdir()
        (tmp_path / name / "template.mustache").write_text(name)
        monkeypatch.chdir(tmp_path / name)
        assert render_template("template.mustache", {}) == name


def test_core_elements_use_preparsed_templates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    preparse_core_templates()
    cached = dict(_template_cache)
    monkeypatch.chdir(CORE_ELEMENTS_PATH / "pl-card")
    assert load_template("pl-card.mustache") in [
        renderer for _, renderer in cached.values()
    ]
