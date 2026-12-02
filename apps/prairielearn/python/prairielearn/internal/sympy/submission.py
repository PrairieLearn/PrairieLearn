"""Normalization, parsing, and serialization of symbolic submissions."""

from collections.abc import Iterable, Sequence

import sympy

from .errors import parse_failure_from_exception
from .names import build_locals_for_eval
from .parser import try_parse_text_as_sympy
from .serialization import json_to_sympy, sympy_to_json
from .source import MappedText, try_normalize_symbolic_input
from .types import (
    AssumptionsDictT,
    SymbolicSubmissionParseResult,
    SymbolicSubmissionParseSuccess,
    SympyParseFailure,
)


def try_parse_symbolic_submission(
    submission: str | None,
    variables: Iterable[str] | None,
    *,
    formula_editor: bool = False,
    formula_editor_latex: str | None = None,
    blank_value: str | None = None,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: Sequence[str] = (),
    # Retained for backwards compatibility with existing callers.
    imaginary_unit: str | None = None,  # ruff:ignore[unused-function-argument]
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> SymbolicSubmissionParseResult:
    """Normalize, parse, and serialize a symbolic element submission.

    A blank value of None rejects blank input; a string supplies its value,
    with an empty string preserving an empty answer.

    Returns:
        A parsed submission, an empty answer, or a formatted parse failure.
    """
    if submission is None:
        return SympyParseFailure("No submitted answer.")

    variable_list = list(variables or ())
    custom_function_list = list(custom_functions)
    try:
        locals_for_eval = build_locals_for_eval(
            variable_list,
            allow_hidden=True,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_function_list,
            assumptions=assumptions,
        )
    except Exception as exc:
        return parse_failure_from_exception(
            submission, exc, allow_complex=allow_complex
        )

    normalized = try_normalize_symbolic_input(
        submission,
        variable_list,
        custom_function_list,
        formula_editor=formula_editor,
        latex=formula_editor_latex,
        allow_trig_functions=allow_trig_functions,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
    )
    if isinstance(normalized, SympyParseFailure):
        return normalized

    source = normalized
    source_is_normalized = True
    if all(char.value.isspace() for char in normalized.chars):
        if blank_value is None:
            return SympyParseFailure("No submitted answer.")
        if not blank_value.strip():
            return SymbolicSubmissionParseSuccess("", "")
        source = MappedText.from_raw_text(blank_value)
        source_is_normalized = False

    result = try_parse_text_as_sympy(
        source,
        normalized=source_is_normalized,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        locals_for_eval=locals_for_eval,
    )
    if isinstance(result, SympyParseFailure):
        return result
    parsed = result.expr

    try:
        submission_json = sympy_to_json(
            parsed,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
        )
        json_to_sympy(
            submission_json,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            simplify_expression=simplify_expression,
        )
    except Exception:
        return SympyParseFailure(
            "Your answer was simplified to this, which contains an invalid expression: "
            f"$${sympy.latex(parsed)}$$"
        )
    return SymbolicSubmissionParseSuccess(parsed, submission_json)
