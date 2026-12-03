import prairielearn as pl


def grade(data: pl.QuestionData) -> None:
    """Initialize once; concurrent submissions of this variant use the same seed."""
    score = data["partial_scores"]["ready"]["score"]
    assert score is not None
    shared_state: dict[str, dict[str, int]] = data.get("shared_state", {})
    if score == 1 and shared_state["workbook"]["seed"] == 0:
        # Stay within JavaScript's safe integer range; reserve zero for unset.
        shared_state["workbook"]["seed"] = int(data["variant_seed"]) % (2**32 - 1) + 1
    data["score"] = score
