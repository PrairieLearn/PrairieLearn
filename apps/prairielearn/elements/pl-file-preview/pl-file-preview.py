import json

import chevron
import lxml.html
import prairielearn as pl
from prairielearn.colors import PLColor

INITIAL_FILE_COUNT = 10


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    required_attribs = []
    optional_attribs = []
    pl.check_attribs(element, required_attribs, optional_attribs)


def render(element_html: str, data: pl.QuestionData) -> str:
    if data["panel"] != "submission":
        return ""

    if data["ai_grading"]:
        # AI grading reads submitted files directly, including files without an
        # input-element marker (such as workspace files).
        return ""

    # Fetch any submitted files
    submitted_files = data["submitted_answers"].get("_files", [])

    # Order alphabetically so we can display them in a consistent order
    names = sorted(file["name"] for file in submitted_files)
    searchable = data["manual_grading"] and len(names) > INITIAL_FILE_COUNT
    visible_names = names[:INITIAL_FILE_COUNT] if searchable else names

    html_params = {
        "uuid": pl.get_uuid(),
        "submission_files_url": data["options"]["submission_files_url"],
        "check_icon_color": PLColor("correct_green"),
        # Pass through format errors from the file input elements
        "errors": data["format_errors"].get("_files", []),
        "has_files": bool(names),
        "files": [
            {"name": name, "index": idx} for idx, name in enumerate(visible_names)
        ],
        "searchable": searchable,
        "file_names_json": json.dumps(names) if searchable else None,
        "file_count": len(names),
    }

    with open("pl-file-preview.mustache", encoding="utf-8") as f:
        return chevron.render(f, html_params).strip()
