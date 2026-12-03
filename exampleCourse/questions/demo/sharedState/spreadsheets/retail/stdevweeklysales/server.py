from typing import TYPE_CHECKING

import prairielearn as pl

# Course helpers are injected at runtime; use their filesystem path for types.
if TYPE_CHECKING:
    from .......serverFilesCourse.shared_spreadsheet import (  # ruff: ignore[relative-imports]
        FILENAMES,
        build_workbook,
        generate_dataset,
    )
else:
    from shared_spreadsheet import FILENAMES, build_workbook, generate_dataset


def generate(data: pl.QuestionData) -> None:
    shared_state: dict[str, dict[str, int]] = data.get("shared_state", {})
    seed = shared_state["workbook"]["seed"]
    spreadsheet, prompts, answers = generate_dataset("retail", seed)
    data["params"].update(prompts.get("stdevweeklysales", {}))
    data["params"]["spreadsheet"] = spreadsheet
    data["params"]["dataset_key"] = str(seed)
    data["params"]["workbook_filename"] = FILENAMES["retail"]
    if "stdevweeklysales" in answers:
        data["correct_answers"]["stdevweeklysales"] = answers["stdevweeklysales"]


def file(data: pl.QuestionData) -> bytes | None:
    if data.get("filename") == data["params"]["workbook_filename"]:
        return build_workbook(
            data["params"]["spreadsheet"], data["params"]["dataset_key"]
        )
