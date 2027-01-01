import json
from typing import Literal

import pytest
import sympy
from prairielearn.internal.sympy import errors, parser, source


@pytest.mark.parametrize("input_type", ["text", "mathjson"])
def test_input_normalization_defers_custom_function_evaluation(
    input_type: Literal["text", "mathjson"],
) -> None:
    calls: list[sympy.Expr] = []

    def custom_function(value: sympy.Expr) -> sympy.Expr:
        calls.append(value)
        return value + 1

    x = sympy.Symbol("x")
    context = parser.build_evaluation_context({
        "variables": {"x": x},
        "functions": {"f": custom_function},
        "helpers": {},
    })
    if input_type == "text":
        mapped = source.normalize_source(
            "f(x)",
            allow_complex=False,
            allow_sets=False,
            interpret_absolute_values=False,
        )
        normalized = parser.normalize_text(mapped, context)
    else:
        normalized = parser.normalize_mathjson(json.dumps(["Apply", "f", "x"]), "f(x)")

    assert calls == []

    result, structure = parser.evaluate_normalized(normalized, context)

    assert calls == [x]
    assert result == x + 1
    assert structure == "f(x)"


@pytest.mark.parametrize("input_type", ["text", "mathjson"])
def test_evaluation_preserves_source_offsets_for_each_input_type(
    input_type: Literal["text", "mathjson"],
) -> None:
    context = parser.build_evaluation_context({
        "variables": {"x": sympy.Symbol("x")},
        "functions": {},
        "helpers": {},
    })
    if input_type == "text":
        mapped = source.normalize_source(
            "x+z",
            allow_complex=False,
            allow_sets=False,
            interpret_absolute_values=False,
        )
        normalized = parser.normalize_text(mapped, context)
    else:
        normalized = parser.normalize_mathjson(
            json.dumps(["Add", "x", {"sym": "z", "sourceOffsets": [2, 3]}]),
            "x+z",
        )

    with pytest.raises(errors.HasInvalidSymbolError) as exc_info:
        parser.evaluate_normalized(normalized, context)

    assert exc_info.value.symbol == "z"
    assert exc_info.value.offset == 2
