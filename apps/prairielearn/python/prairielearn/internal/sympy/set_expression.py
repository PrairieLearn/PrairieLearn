"""Set-only policy wrapper around the shared symbolic expression grammar."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import TYPE_CHECKING

import sympy

from .errors import (
    BaseSympyError,
    HasParseError,
    _HasSetExpressionError,
    parse_failure_from_exception,
    point_to_error,
)

if TYPE_CHECKING:
    from collections.abc import Iterable

    from .types import SympyJson


NAMED_SETS = {
    "RR": sympy.S.Reals,
    "QQ": sympy.S.Rationals,
    "ZZ": sympy.S.Integers,
    "NN": sympy.S.Naturals0,
    "CC": sympy.S.Complexes,
}
NAMED_SET_NAMES = frozenset(NAMED_SETS)
_SET_OPERATOR_NAMES = frozenset({"U", "cup", "cap"})


class SetSyntax(Enum):
    TUPLE = "tuple"
    INTERVAL = "interval"


@dataclass(frozen=True, slots=True)
class SetParseSuccess:
    expr: sympy.Set
    json: SympyJson
    mathjson: str | None = None


@dataclass(frozen=True, slots=True)
class SetParseFailure:
    error: str


type SetParseResult = SetParseSuccess | SetParseFailure


def validate_names(variables: Iterable[str], custom_functions: Iterable[str]) -> None:
    """Reject instructor names that shadow the unqualified named-set syntax."""
    variable_names = set(variables)
    function_names = set(custom_functions)
    conflicting_named_variables = sorted(NAMED_SET_NAMES.intersection(variable_names))
    conflicting_named_functions = sorted(NAMED_SET_NAMES.intersection(function_names))
    if conflicting_named_variables:
        raise ValueError(
            "Named sets cannot be used as variable names: "
            + ", ".join(conflicting_named_variables)
        )
    if conflicting_named_functions:
        raise ValueError(
            "Named sets cannot be used as custom function names: "
            + ", ".join(conflicting_named_functions)
        )
    conflicting_operators = sorted(
        _SET_OPERATOR_NAMES.intersection(variable_names | function_names)
    )
    if conflicting_operators:
        raise ValueError(
            "Set operators cannot be used as variable or custom function names: "
            + ", ".join(conflicting_operators)
        )


def is_representable_set(
    value: sympy.Basic, *, syntax: SetSyntax = SetSyntax.TUPLE
) -> bool:
    """Return whether the set can round-trip through the set-only grammar."""
    if value in NAMED_SETS.values() or value is sympy.S.EmptySet:
        return True
    if isinstance(value, sympy.Interval):
        return syntax is SetSyntax.INTERVAL
    if isinstance(value, sympy.FiniteSet):
        for item in value.args:
            if isinstance(item, sympy.Set):
                if not is_representable_set(item, syntax=syntax):
                    return False
            elif isinstance(item, sympy.Tuple):
                if syntax is not SetSyntax.TUPLE or len(item) < 2:
                    return False
                if not all(isinstance(coordinate, sympy.Expr) for coordinate in item):
                    return False
        return True
    if isinstance(value, (sympy.Union, sympy.Intersection, sympy.Complement)):
        return all(
            isinstance(item, sympy.Set) and is_representable_set(item, syntax=syntax)
            for item in value.args
        )
    return False


def format_parse_error(
    submission: str, error: BaseSympyError, *, allow_complex: bool
) -> str:
    if isinstance(error, _HasSetExpressionError):
        return error.message
    if isinstance(error, HasParseError):
        return (
            "Your answer has a syntax error near "
            f"<code>{point_to_error(submission, error.offset)}</code>."
        )

    return parse_failure_from_exception(
        submission, error, allow_complex=allow_complex
    ).error
