"""Shared contracts for symbolic parsing and serialization."""

import ast
from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum
from typing import Any, Literal, NotRequired, TypedDict

import sympy

SympyMapT = dict[str, sympy.Basic | complex]


SympyFunctionMapT = dict[str, Callable[..., Any]]


AssumptionsDictT = dict[str, dict[str, Any]]

"""
A dictionary of assumptions for variables in the expression.

Examples:
    >>> {"x": {"positive": True}, "y": {"real": True}}
"""


ASTWhiteListT = tuple[type[ast.AST], ...]


class SympyJson(TypedDict):
    """A class with type signatures for the SymPy JSON dict"""

    _type: Literal["sympy"]
    _value: str
    _variables: list[str]
    _assumptions: NotRequired[AssumptionsDictT]
    _custom_functions: NotRequired[list[str]]


@dataclass(frozen=True, slots=True)
class SympyParseSuccess:
    expr: sympy.Expr


@dataclass(frozen=True, slots=True)
class SympyParseFailure:
    error: str


type SympyParseResult = SympyParseSuccess | SympyParseFailure


class LocalsForEval(TypedDict):
    """A class with type signatures for the locals_for_eval dict"""

    functions: SympyFunctionMapT
    variables: SympyMapT
    helpers: SympyFunctionMapT


class ASTSympyType(Enum):
    SCALAR = "number"
    SET = "set"
    TUPLE = "tuple"
    BOOL = "true/false"
    STRING = "text"

    def __str__(self) -> str:
        """Returns `self.value`"""
        return self.value


@dataclass(frozen=True, slots=True)
class SymbolicSubmissionParseSuccess:
    expr: sympy.Expr | Literal[""]
    json: SympyJson | Literal[""]
    mathjson: str | None = None


type SymbolicSubmissionParseResult = SymbolicSubmissionParseSuccess | SympyParseFailure
