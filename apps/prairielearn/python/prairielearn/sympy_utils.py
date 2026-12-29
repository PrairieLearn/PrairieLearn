"""Utility functions for parsing and evaluating SymPy expressions.

```python
from prairielearn.sympy_utils import ...
```
"""

import ast
import html
import re
import string
import unicodedata
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from enum import Enum
from functools import lru_cache, wraps
from io import StringIO
from itertools import chain, pairwise
from tokenize import NAME, NUMBER, OP, TokenError, TokenInfo, generate_tokens
from types import CodeType
from types import MappingProxyType as FrozenDict
from typing import (
    Any,
    Final,
    Literal,
    NotRequired,
    TypedDict,
    TypeGuard,
    cast,
)

import sympy
from sympy.parsing import sympy_parser
from sympy.parsing.sympy_parser import DICT, TOKEN, TRANS
from sympy.printing.str import StrPrinter

from prairielearn.internal import sympy_constants as const
from prairielearn.misc_utils import full_unidecode

__all__ = [
    "SET_NOTATION_OPERATORS",
    "STANDARD_OPERATORS",
    "SYMPY_PARSE_ERROR_WITHOUT_LOCATION",
    "ASTSympyType",
    "ASTWhiteListT",
    "AssumptionsDictT",
    "BaseSympyError",
    "CheckAST",
    "FunctionNameWithoutArgumentsError",
    "HasArgumentTypeError",
    "HasCommentError",
    "HasComplexError",
    "HasConflictingFunctionError",
    "HasConflictingVariableError",
    "HasEscapeError",
    "HasFloatError",
    "HasFunctionArityError",
    "HasInvalidAssumptionError",
    "HasInvalidExpressionError",
    "HasInvalidFunctionError",
    "HasInvalidSymbolError",
    "HasInvalidVariableError",
    "HasParseError",
    "HasSetNotationError",
    "LocalsForEval",
    "SymbolicSubmissionParseResult",
    "SymbolicSubmissionParseSuccess",
    "SympyFunctionMapT",
    "SympyJson",
    "SympyMapT",
    "SympyParseFailure",
    "SympyParseResult",
    "SympyParseSuccess",
    "ast_check_str",
    "convert_string_to_sympy",
    "convert_string_to_sympy_with_source",
    "evaluate",
    "evaluate_with_source",
    "find_symbol_offset",
    "get_builtin_callable_functions",
    "get_builtin_constants",
    "get_builtin_functions",
    "get_items_list",
    "greek_unicode_transform",
    "is_sympy_json",
    "json_to_sympy",
    "point_to_error",
    "sympy_check",
    "sympy_to_json",
    "try_parse_string_as_sympy",
    "try_parse_symbolic_submission",
    "validate_names_for_conflicts",
    "validate_string_as_sympy",
]

STANDARD_OPERATORS = const.standard_operators
SET_NOTATION_OPERATORS = const.set_notation_operators
# Compatibility alias for code that previously accessed the container class.
_Constants = const
SYMPY_PARSE_ERROR_WITHOUT_LOCATION = (
    "Your answer has a syntax error. "
    "This issue might be caused by mismatched parentheses or some other misplaced symbol."
)
_SET_DIFFERENCE_TRANSLATION = str.maketrans({"\\": "-", "\u2216": "-"})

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


@dataclass(frozen=True, slots=True)
class _MappedChar:
    """One transformed character and its offset in the raw source."""

    value: str
    raw_offset: int

    def __post_init__(self) -> None:
        """Validate that this token represents one transformed character."""
        if len(self.value) != 1:
            raise ValueError(f"{type(self)} must contain exactly one character")

    def replace_with(self, text: Sequence[str]) -> "tuple[_MappedChar, ...]":
        """Map each character in text to this character's raw source offset."""
        return tuple(_MappedChar(char, self.raw_offset) for char in text)


@dataclass(frozen=True, slots=True)
class _MappedEdit:
    """Replace a half-open span of the current mapped text."""

    start: int
    end: int
    replacement: tuple[_MappedChar, ...]


@dataclass(frozen=True, slots=True)
class _MappedText:
    """Transformed characters mapped to offsets in the immutable raw source."""

    raw_text: str
    chars: tuple[_MappedChar, ...]

    def __post_init__(self) -> None:
        """Validate that token provenance refers to the raw source in order."""
        if any(
            token.raw_offset < 0 or token.raw_offset >= len(self.raw_text)
            for token in self.chars
        ):
            raise ValueError("MappedText offsets must refer to the raw source")
        if any(
            left.raw_offset > right.raw_offset
            for left, right in zip(self.chars, self.chars[1:], strict=False)
        ):
            raise ValueError("MappedText offsets must be nondecreasing")

    def text(self) -> str:
        return "".join(token.value for token in self.chars)

    def raw_offset_at(self, index: int) -> int:
        """Return the raw source offset of a transformed character."""
        return self.chars[index].raw_offset

    def raw_char_at(self, index: int) -> str:
        """Return the raw source character corresponding to a transformed character."""
        return self.raw_text[self.raw_offset_at(index)]

    def next_non_whitespace(self, index: int) -> tuple[int, str] | None:
        """Return the next non-whitespace character and its index."""
        while index < len(self.chars):
            char = self.chars[index].value
            if not char.isspace():
                return index, char
            index += 1
        return None

    def tokenize(self) -> Iterator[tuple[int, TokenInfo]]:
        stream = StringIO(self.text())
        row_starts: list[int] = []

        def readline() -> str:
            row_starts.append(stream.tell())
            return stream.readline()

        try:
            for token in generate_tokens(readline):
                yield row_starts[token.start[0] - 1] + token.start[1], token
        except IndentationError as exc:
            offset = -1
            if exc.lineno is not None and exc.text is not None:
                column = len(exc.text) - len(exc.text.lstrip())
                offset = self.raw_offset_at(row_starts[exc.lineno - 1] + column)
            raise HasParseError(offset) from exc

    @classmethod
    def from_raw_text(cls, text: str) -> "_MappedText":
        """Make a new _MappedText with the default source offsets"""
        return cls(
            text,
            tuple(_MappedChar(char, offset) for offset, char in enumerate(text)),
        )

    def with_chars(self, chars: Iterable[_MappedChar]) -> "_MappedText":
        """Build transformed source from characters mapped to the same raw source."""
        return _MappedText(self.raw_text, tuple(chars))

    def map_chars(
        self,
        transformation: Callable[[int, str], str],
    ) -> "_MappedText":
        """Replace each character, preserving its raw offset for every replacement.

        Callback indices refer to the current characters, before any replacements.

        Returns:
            A new source with the character replacements applied.
        """
        return self.with_chars(
            replacement
            for index, char in enumerate(self.chars)
            for replacement in char.replace_with(transformation(index, char.value))
        )

    def edit(
        self, start: int, end: int, text: str, *, anchor: int | None = None
    ) -> _MappedEdit:
        """Construct an edit mapping replacement text to one source character.

        The anchor is a current character index, defaulting to start. Nonempty
        insertions at the end require an explicit anchor. Empty text deletes the
        span without requiring an anchor.

        Returns:
            An edit whose replacement characters share the anchor's raw offset.
        """
        anchor_index = start if anchor is None else anchor
        replacement = self.chars[anchor_index].replace_with(text) if text else ()
        return _MappedEdit(start, end, replacement)

    def apply_edits(
        self, edits: Iterable[_MappedEdit], *, sort_by_start: bool = False
    ) -> "_MappedText":
        """Apply ordered, non-overlapping edits using current character indices.

        Zero-width spans insert text, retaining the supplied order for insertions
        at the same position. Set sort_by_start to order edits by their start index.
        Replacement characters retain their supplied offsets.

        Returns:
            A new source with the edits applied.

        Raises:
            ValueError: If spans are unordered, overlapping, or outside the source.
        """
        chars: list[_MappedChar] = []
        position = 0
        if sort_by_start:
            edits = sorted(edits, key=lambda edit: edit.start)
        for edit in edits:
            if not position <= edit.start <= edit.end <= len(self.chars):
                raise ValueError(
                    "MappedText edits must be ordered, non-overlapping, and within the source"
                )
            chars.extend(self.chars[position : edit.start])
            chars.extend(edit.replacement)
            position = edit.end
        chars.extend(self.chars[position:])
        return self.with_chars(chars)


def is_sympy_json(json: Any) -> TypeGuard[SympyJson]:
    """Check if the input is a valid SymPy JSON dict.

    Returns:
        `True` if the input is a valid SymPy JSON dict, `False` otherwise.
    """
    return (
        isinstance(json, dict)
        and json.get("_type") == "sympy"
        and isinstance(json.get("_value"), str)
        and isinstance(json.get("_variables"), list)
        and isinstance(json.get("_assumptions", {}), dict)
        and isinstance(json.get("_custom_functions", []), list)
    )


class LocalsForEval(TypedDict):
    """A class with type signatures for the locals_for_eval dict"""

    functions: SympyFunctionMapT
    variables: SympyMapT
    helpers: SympyFunctionMapT


class _SympyJsonStrPrinter(StrPrinter):
    """String printer that keeps set notation parseable by avoiding banned ast nodes.

    Callers must deserialize with `allow_sets=True` or the literal forms will be rejected.
    """

    def __init__(self, *, allow_complex: bool) -> None:
        super().__init__()
        self.allow_complex = allow_complex

    def _print_Exp1(self, expr: sympy.Basic) -> str:  # pyright: ignore[reportIncompatibleMethodOverride] # ruff:ignore[unused-method-argument, invalid-function-name]
        return "_Exp1"

    def _print_ImaginaryUnit(self, expr: sympy.Basic) -> str:  # pyright: ignore[reportIncompatibleMethodOverride] # ruff:ignore[unused-method-argument, invalid-function-name]
        if self.allow_complex:
            return "_ImaginaryUnit"
        return "I"

    def _print_EmptySet(self, expr: sympy.Set) -> str:  # pyright: ignore[reportIncompatibleMethodOverride] # ruff:ignore[unused-method-argument, invalid-function-name]
        return "{}"

    def _print_Interval(self, i: sympy.Interval) -> str:  # ruff:ignore[invalid-function-name]
        start, end = self._print(i.start), self._print(i.end)
        left = "(" if i.left_open else "["
        right = ")" if i.right_open else "]"
        return f"{left}{start}, {end}{right}"


# Safe evaluation of user input to convert from string to sympy expression.
#
# Adapted from:
# https://stackoverflow.com/a/30516254
#
# Documentation of ast:
# https://docs.python.org/3/library/ast.html
#
# More documentation of ast:
# https://greentreesnakes.readthedocs.io/
#
# FIXME: As of 2017-08-27 there is an open sympy issue discussing a
# similar approach: https://github.com/sympy/sympy/issues/10805 and an
# associated PR: https://github.com/sympy/sympy/pull/12524 but it is
# unclear when/if they will be merged. We should check once sympy 1.2
# is released and see whether we can switch to using
# `sympify(..., safe=True)`.
#
# For examples of the type of attacks that we are avoiding:
# https://nedbatchelder.com/blog/201206/eval_really_is_dangerous.html
# http://blog.delroth.net/2013/03/escaping-a-python-sandbox-ndh-2013-quals-writeup/
#
# Another class of attacks is those that try and consume excessive
# memory or CPU (e.g., `10**100**100`). We handle these attacks by the
# fact that the entire element code runs in an isolated subprocess, so
# this type of input will be caught and treated as a question code
# failure.
#
# Other approaches for safe(r) eval in Python are:
#
# PyParsing:
#     http://pyparsing.wikispaces.com
#     http://pyparsing.wikispaces.com/file/view/fourFn.py
#
# RestrictedPython:
#     https://pypi.python.org/pypi/RestrictedPython
#     http://restrictedpython.readthedocs.io/
#
# Handling timeouts explicitly:
#     http://code.activestate.com/recipes/496746-restricted-safe-eval/
#
# A similar (but more complex) approach to us:
#     https://github.com/newville/asteval


class BaseSympyError(Exception):
    """Exception base class for SymPy parsing errors"""


class HasConflictingVariableError(BaseSympyError):
    pass


class HasConflictingFunctionError(BaseSympyError):
    pass


class HasInvalidAssumptionError(BaseSympyError):
    pass


@dataclass
class HasFloatError(BaseSympyError):
    n: float


class HasComplexError(BaseSympyError):
    pass


@dataclass
class HasSetNotationError(BaseSympyError):
    pass


@dataclass
class HasInvalidExpressionError(BaseSympyError):
    offset: int


@dataclass
class HasInvalidFunctionError(BaseSympyError):
    offset: int
    text: str


@dataclass
class FunctionNameWithoutArgumentsError(BaseSympyError):
    offset: int
    text: str


@dataclass
class HasParseError(BaseSympyError):
    offset: int


@dataclass
class HasEscapeError(BaseSympyError):
    offset: int


@dataclass
class HasCommentError(BaseSympyError):
    offset: int


@dataclass
class HasInvalidSymbolError(BaseSympyError):
    symbol: str
    offset: int | None = None


# Deprecated / unused, kept for backwards compatibility.
@dataclass
class HasInvalidVariableError(BaseSympyError):
    """Deprecated / unused."""

    offset: int
    text: str


class ASTSympyType(Enum):
    SCALAR = "number"
    SET = "set"
    BOOL = "true/false"
    STRING = "text"

    def __str__(self) -> str:
        """Returns `self.value`"""
        return self.value


_SET_OPERATION_FUNCTIONS: Final[FrozenDict[type[ast.operator], str]] = FrozenDict({
    ast.Add: "Union",
    ast.Sub: "Complement",
    ast.BitAnd: "Intersection",
    ast.BitOr: "Union",
})


def _allows_legacy_custom_function_override(name: str) -> bool:
    return name in const.legacy_custom_function_overrides


@dataclass
class HasArgumentTypeError(BaseSympyError):
    fn: str
    got: ASTSympyType
    allowable_types: Sequence[ASTSympyType]
    arg_idx: int
    offset: int = -1

    def format_allowable_types(self) -> str:
        if len(self.allowable_types) == 1:
            return f"a {self.allowable_types[0]}"
        return f"either {_format_comma_separated(list(dict.fromkeys(self.allowable_types)))}"


@dataclass
class HasFunctionArityError(BaseSympyError):
    fn: str
    provided: int
    expected: str
    offset: int = -1


def _builtin_function_arities(name: str) -> tuple[int, ...] | None:
    """Return the argument counts a built-in function accepts, or None if any count is allowed."""
    if name in const.builtin_function_arity_overrides:
        return const.builtin_function_arity_overrides[name]
    function = const.functions.get(name) or const.trig_functions.get(name)
    nargs = getattr(function, "nargs", None)
    if isinstance(nargs, sympy.FiniteSet):
        return tuple(sorted(int(cast(sympy.Integer, arity)) for arity in nargs))
    return None


class CheckAST(ast.NodeVisitor):
    whitelist: ASTWhiteListT
    variables: SympyMapT
    functions: SympyFunctionMapT
    resolved_names: Mapping[str, Any]
    __parents: dict[int, ast.AST]
    __set_operations: set[ast.BinOp | ast.Call]
    __type_cache: dict[int, ASTSympyType | None]

    __unparsed_opstr: FrozenDict[type[ast.AST], str] = FrozenDict({
        ast.Add: "+",
        ast.BitAnd: "&",
        ast.BitOr: "|",
        ast.Div: "/",
        ast.Mod: "%",
        ast.Mult: "*",
        ast.Pow: "**",
        ast.Sub: "-",
    })

    def __init__(
        self,
        whitelist: ASTWhiteListT,
        variables: SympyMapT,
        functions: SympyFunctionMapT,
        *,
        allow_sets: bool = False,
        resolved_names: Mapping[str, Any] | None = None,
    ) -> None:
        self.whitelist = whitelist
        self.variables = variables
        self.functions = functions
        self.resolved_names = variables if resolved_names is None else resolved_names
        self.__parents = {}
        self.__set_operations = set()
        self.__type_cache = {}
        self.allow_sets = allow_sets

    def visit(self, node: ast.AST) -> ASTSympyType | None:
        if not isinstance(node, self.whitelist):
            err_node = self.get_parent_with_location(node)
            raise HasInvalidExpressionError(err_node.col_offset)
        return super().visit(node)

    def is_name_of_function(self, node: ast.AST) -> bool:
        # The node is the name of a function if all of the following are true:
        # 1) it has type ast.Name
        # 2) its parent has type ast.Call
        # 3) it is not in the list of parent's args
        if not isinstance(node, ast.Name):
            return False

        parent = self.__parents[id(node)]

        return isinstance(parent, ast.Call) and (node not in parent.args)

    def get_parent_with_location(self, node: ast.AST) -> Any:
        while id(node) in self.__parents:
            if hasattr(node, "col_offset"):
                return node

            node = self.__parents[id(node)]

        return node

    def check_expression(self, expr: str) -> None:
        self._check_expression(expr)

    def _check_expression(
        self, expr: str
    ) -> tuple[ast.Expression, frozenset[ast.BinOp | ast.Call]]:
        # Parse (convert string to AST)
        try:
            root = ast.parse(expr, mode="eval")
        except SyntaxError as exc:
            offset = exc.offset if exc.offset is not None else -1
            raise HasParseError(offset) from exc

        # Link each node to its parent
        self.__parents = {
            id(child): node
            for node in ast.walk(root)
            for child in ast.iter_child_nodes(node)
        }
        try:
            self.visit(root)
            return root, frozenset(self.__set_operations)
        finally:
            self.__parents = {}
            self.__set_operations = set()
            self.__type_cache = {}

    def _set_type(
        self, node: ast.AST, inferred_type: ASTSympyType | None
    ) -> ASTSympyType | None:
        self.__type_cache[id(node)] = inferred_type
        return inferred_type

    def _get_type(self, node: ast.AST) -> ASTSympyType | None:
        if id(node) in self.__type_cache:
            return self.__type_cache[id(node)]
        return self.visit(node)

    def visit_Expression(self, node: ast.Expression) -> ASTSympyType | None:
        return self._set_type(node, self._get_type(node.body))

    def visit_Constant(self, node: ast.Constant) -> ASTSympyType | None:
        if node.value is True or node.value is False:
            return self._set_type(node, ASTSympyType.BOOL)
        if node.kind is not None:
            return self._set_type(node, ASTSympyType.STRING)
        return self._set_type(node, ASTSympyType.SCALAR)

    def visit_Name(self, node: ast.Name) -> ASTSympyType | None:
        if not isinstance(node.ctx, ast.Load) or self.is_name_of_function(node):
            return self._set_type(node, None)

        is_variable = node.id in self.variables
        if not is_variable and node.id in self.functions:
            err_node = self.get_parent_with_location(node)
            raise FunctionNameWithoutArgumentsError(err_node.col_offset, err_node.id)

        if is_variable or node.id in self.resolved_names:
            value = self.resolved_names.get(node.id, self.variables.get(node.id))
            if self.allow_sets and isinstance(value, sympy.Set):
                return self._set_type(node, ASTSympyType.SET)
            if isinstance(value, (sympy.Expr, complex)):
                return self._set_type(node, ASTSympyType.SCALAR)

        return self._set_type(node, None)

    def visit_Call(self, node: ast.Call) -> ASTSympyType | None:
        if isinstance(node.func, ast.Name) and node.func.id not in self.functions:
            err_node = self.get_parent_with_location(node)
            raise HasInvalidFunctionError(err_node.col_offset, err_node.func.id)

        self.generic_visit(node)

        if not isinstance(node.func, ast.Name):
            return self._set_type(node, None)

        name, args = node.func.id, node.args
        resolved_function = self.resolved_names.get(name)
        match name:
            case "Symbol":
                return self._set_type(node, None)
            case "Integer" | "Float":
                overloads = [ASTSympyType.SCALAR], [ASTSympyType.STRING]
                self._enforce_signature(name, args, *overloads)
                return self._set_type(node, ASTSympyType.SCALAR)
            case fn if (
                self.allow_sets
                and fn in const.set_functions
                and resolved_function == const.set_functions[fn]
            ):
                inferred_type = self._infer_set_function_type(name, args)
                if fn in _SET_OPERATION_FUNCTIONS.values():
                    self.__set_operations.add(node)
                return self._set_type(node, inferred_type)
            case fn if fn in const.functions or fn in const.trig_functions:
                arities = _builtin_function_arities(fn) or (len(args),)
                self._enforce_signature(
                    fn, args, *(arity * [ASTSympyType.SCALAR] for arity in arities)
                )
                return self._set_type(node, ASTSympyType.SCALAR)
            case _:
                return self._set_type(node, None)

    def visit_UnaryOp(self, node: ast.UnaryOp) -> ASTSympyType | None:
        operand_type = self._get_type(node.operand)
        if operand_type == ASTSympyType.SET:
            err_node = self.get_parent_with_location(node)
            raise HasInvalidExpressionError(err_node.col_offset)
        return self._set_type(node, operand_type)

    def visit_BinOp(self, node: ast.BinOp) -> ASTSympyType | None:
        op_str = self.__unparsed_opstr.get(type(node.op))
        if op_str is None:
            return self._set_type(node, None)
        inferred_type = self._infer_bin_op_type(op_str, node.left, node.right)
        if (
            inferred_type == ASTSympyType.SET
            and type(node.op) in _SET_OPERATION_FUNCTIONS
        ):
            self.__set_operations.add(node)
        return self._set_type(node, inferred_type)

    def _enforce_signature(
        self,
        fn_name: str,
        args: Sequence[ast.expr],
        *overloads: Sequence[ASTSympyType | None],
    ) -> tuple[ASTSympyType | None, ...]:
        arity_matches = [s for s in overloads if len(s) == len(args)]
        if not arity_matches:
            msg = _format_comma_separated(sorted(set(map(len, overloads))))
            raise HasFunctionArityError(fn_name, len(args), msg)

        arg_types = tuple(map(self._get_type, args))

        fails: list[tuple[int, ASTSympyType, ASTSympyType]] = []
        for signature in arity_matches:
            for i, (expected, got) in enumerate(zip(signature, arg_types, strict=True)):
                if got is not None and expected is not None and got != expected:
                    fails.append((i, expected, got))
                    break
            else:
                return arg_types

        arg_index, _, got = max(fails, key=lambda f: f[0])
        expecteds = [e for i, e, _ in fails if i == arg_index]
        raise HasArgumentTypeError(
            fn_name,
            got,
            expecteds,
            arg_idx=arg_index,
        )

    def _infer_set_function_type(
        self, name: str, args: list[ast.expr]
    ) -> ASTSympyType | None:
        match name:
            case "FiniteSet":
                return ASTSympyType.SET
            case "Interval":
                self._enforce_signature(
                    name,
                    args,
                    (ASTSympyType.SCALAR, ASTSympyType.SCALAR),
                    (2 * [ASTSympyType.SCALAR] + 2 * [ASTSympyType.BOOL]),
                )
                return ASTSympyType.SET
            case "Complement":
                self._enforce_signature(name, args, 2 * [ASTSympyType.SET])
                return ASTSympyType.SET
            case "Union" | "Intersection":
                if not args:
                    raise HasFunctionArityError(name, len(args), "1+")
                self._enforce_signature(name, args, len(args) * [ASTSympyType.SET])
                return ASTSympyType.SET
            case _:
                return None

    def _infer_bin_op_type(
        self, op: str, left: ast.expr, right: ast.expr
    ) -> ASTSympyType | None:
        match op:
            case "|" | "&":
                left_type, right_type = self._enforce_signature(
                    op, (left, right), 2 * [ASTSympyType.SET]
                )
                return left_type or right_type
            case "-" | "+":
                overloads = (2 * [ASTSympyType.SET]), (2 * [ASTSympyType.SCALAR])
                left_type, right_type = self._enforce_signature(
                    op, (left, right), *overloads
                )
                return left_type or right_type
            case "**" | "*" | "/" | "%":
                self._enforce_signature(op, (left, right), 2 * [ASTSympyType.SCALAR])
                return ASTSympyType.SCALAR
            case _:
                lt, rt = self._get_type(left), self._get_type(right)
                if lt is None or rt is None or lt == rt:
                    return lt or rt
                return None


def _ast_check_str(
    expr: str,
    locals_for_eval: LocalsForEval,
    *,
    allow_sets: bool = False,
    resolved_names: Mapping[str, Any] | None = None,
) -> tuple[ast.Expression, frozenset[ast.BinOp | ast.Call]]:
    """Check an expression and return its parsed AST and validated set operations."""
    # Disallow AST nodes that are not in whitelist
    #
    # Be very careful about adding to the list below. In particular,
    # do not add `ast.Attribute` without fully understanding the
    # reflection-based attacks described by
    # https://nedbatchelder.com/blog/201206/eval_really_is_dangerous.html
    # http://blog.delroth.net/2013/03/escaping-a-python-sandbox-ndh-2013-quals-writeup/
    #
    # Note some whitelist items were removed in this PR:
    # https://github.com/PrairieLearn/PrairieLearn/pull/7020
    # If there are compatibility issues, try adding those items back.
    whitelist: ASTWhiteListT = (
        ast.Load,
        ast.Expression,
        ast.Call,
        ast.Name,
        ast.Constant,
        ast.UnaryOp,
        ast.UAdd,
        ast.USub,
        ast.BinOp,
        ast.Add,
        ast.Sub,
        ast.Mult,
        ast.Div,
        ast.Mod,
        ast.Pow,
        ast.BitAnd,
        ast.BitOr,
    )

    if resolved_names is None:
        local_names = {
            name: value
            for values in locals_for_eval.values()
            for name, value in cast(Mapping[str, Any], values).items()
        }
        resolved_names = const.sympy_globals | local_names

    return CheckAST(
        whitelist,
        locals_for_eval["variables"],
        locals_for_eval["helpers"] | locals_for_eval["functions"],
        allow_sets=allow_sets,
        resolved_names=resolved_names,
    )._check_expression(expr)


def ast_check_str(
    expr: str, locals_for_eval: LocalsForEval, *, allow_sets: bool = False
) -> None:
    """Check the AST of the expression for security, whitelisting only certain nodes.

    This prevents the user from executing arbitrary code through `eval_expr`.
    """
    _ast_check_str(expr, locals_for_eval, allow_sets=allow_sets)


def _validate_ast_structure(
    expression_ast: ast.Expression,
    locals_for_eval: LocalsForEval,
    *,
    allow_extra_symbols: bool,
) -> None:
    """Validate nodes that SymPy evaluation could remove from the result."""
    valid_symbols = set().union(
        *(cast(SympyMapT, inner_dict).keys() for inner_dict in locals_for_eval.values())
    )
    invalid_symbols: set[str] = set()
    float_value: float | None = None
    for node in ast.walk(expression_ast):
        if (
            not isinstance(node, ast.Call)
            or not isinstance(node.func, ast.Name)
            or len(node.args) != 1
            or not isinstance(node.args[0], ast.Constant)
        ):
            continue

        value = node.args[0].value
        if (
            node.func.id == "Symbol"
            and not allow_extra_symbols
            and isinstance(value, str)
            and value not in valid_symbols
        ):
            invalid_symbols.add(value)
        if (
            node.func.id == "Float"
            and float_value is None
            and isinstance(value, (int, float, str))
        ):
            try:
                float_value = float(value)
            except ValueError:
                continue

    if invalid_symbols:
        # Evaluated SymPy expressions order symbols canonically before sympy_check
        # traverses them. Preserve which invalid symbol existing errors identify.
        invalid_symbol = max(
            invalid_symbols,
            key=lambda symbol: sympy.default_sort_key(sympy.Symbol(symbol)),
        )
        raise HasInvalidSymbolError(invalid_symbol)
    if float_value is not None:
        raise HasFloatError(float_value)


class _SetOperationTransformer(ast.NodeTransformer):
    """Keep validated set operations unevaluated."""

    def __init__(
        self,
        set_operations: frozenset[ast.BinOp | ast.Call],
        occupied_names: Iterable[str],
    ) -> None:
        self._set_operations = set_operations
        self._function_names: dict[type[ast.operator], str] = {}
        self.evaluation_locals: SympyFunctionMapT = {}

        used_names = set(occupied_names)
        protected_names: dict[str, str] = {}
        for operation_type in {
            type(node.op) for node in set_operations if isinstance(node, ast.BinOp)
        }:
            function_name = _SET_OPERATION_FUNCTIONS[operation_type]
            protected_name = protected_names.get(function_name)
            if protected_name is None:
                protected_name = f"_pl_set_operation_{function_name}"
                while protected_name in used_names:
                    protected_name += "_"
                used_names.add(protected_name)
                protected_names[function_name] = protected_name
                self.evaluation_locals[protected_name] = const.set_functions[
                    function_name
                ]
            self._function_names[operation_type] = protected_name

    def visit_BinOp(self, node: ast.BinOp) -> ast.AST:
        node = cast(ast.BinOp, self.generic_visit(node))
        if node not in self._set_operations:
            return node

        function_name = self._function_names[type(node.op)]
        return ast.copy_location(
            ast.Call(
                func=ast.Name(id=function_name, ctx=ast.Load()),
                args=[node.left, node.right],
                keywords=[ast.keyword(arg="evaluate", value=ast.Constant(value=False))],
            ),
            node,
        )

    def visit_Call(self, node: ast.Call) -> ast.AST:
        node = cast(ast.Call, self.generic_visit(node))
        if node in self._set_operations:
            node.keywords.append(
                ast.keyword(arg="evaluate", value=ast.Constant(value=False))
            )
        return node


def sympy_check(
    expr: sympy.Expr,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool,
    allow_sets: bool,
    allow_extra_symbols: bool = False,
    # True would ensure semantic checks by default but break compatibility.
    check_evaluated_complex: bool = False,
) -> None:
    """Check the SymPy expression for complex numbers, invalid symbols, and floats."""
    valid_symbols = set().union(
        *(cast(SympyMapT, inner_dict).keys() for inner_dict in locals_for_eval.values())
    )

    def check_nodes(
        root: sympy.Basic, *, check_structure: bool, check_complex: bool
    ) -> None:
        checked_nodes: set[sympy.Basic] | None = (
            set() if check_evaluated_complex else None
        )
        work_stack: deque[sympy.Basic] = deque([root])

        while work_stack:
            item = work_stack.pop()
            if checked_nodes is not None:
                if item in checked_nodes:
                    continue
                checked_nodes.add(item)

            if check_structure:
                # Avoid str(item) on every node: printing each subtree is quadratic in
                # the size of the expression and dominates parse time.
                if (
                    not allow_extra_symbols
                    and isinstance(item, sympy.Symbol)
                    and (str_item := str(item)) not in valid_symbols
                ):
                    raise HasInvalidSymbolError(str_item)
                if isinstance(item, sympy.Float):
                    raise HasFloatError(float(str(item)))
                if not allow_sets and isinstance(item, sympy.Set):
                    raise HasSetNotationError
            if check_complex and not allow_complex and _is_disallowed_complex(item):
                raise HasComplexError("complex values not allowed")

            work_stack.extend(item.args)

    # SymPy's assumptions can be inconsistent for unevaluated arithmetic trees.
    # When checking an evaluated copy, only use the original tree for structural
    # validation so that it remains available for display without determining
    # whether the expression is complex.
    check_nodes(
        expr,
        check_structure=True,
        check_complex=not check_evaluated_complex,
    )

    if check_evaluated_complex:
        # Reevaluate the existing tree without reparsing, while preserving the
        # unevaluated result returned for display.
        try:
            evaluated_expr = expr.doit(deep=True)
        except Exception as exc:
            raise BaseSympyError from exc
        check_nodes(evaluated_expr, check_structure=False, check_complex=True)


def _is_disallowed_complex(item: sympy.Basic) -> bool:
    """Return whether an expression is a finite complex value."""
    if item is sympy.I:
        return True

    # The is_finite guard excludes zoo (complex infinity from 1/0) and similar
    # non-finite values, which aren't complex in the student-input sense.
    # is_extended_real can trigger internal SymPy bugs on certain unevaluated
    # expressions (e.g. sec(0) with evaluateFalse).
    try:
        return (
            item.is_extended_real is False
            and getattr(item, "is_finite", None) is not False
        )
    except AttributeError:
        return False


def evaluate(
    expr: str,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool = False,
    allow_sets: bool = False,
) -> sympy.Expr:
    """Evaluate a SymPy expression string with a given set of locals, and return only the result.

    Returns:
        A SymPy expression.
    """
    return evaluate_with_source(
        expr,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
    )[0]


def _format_comma_separated(items: Iterable[Any], last_conjunction: str = "or") -> str:
    comma_sep = ", ".join(map(str, items))
    return f" {last_conjunction} ".join(comma_sep.rsplit(", ", maxsplit=1))


def _normalize_unicode_source(
    source: _MappedText,
    *,
    formula_editor: bool = False,
    allow_sets: bool = False,
) -> _MappedText:
    """Normalize Unicode while retaining the raw offset of every output character."""

    def normalize_char(index: int, char: str) -> str:
        if allow_sets:
            char = char.translate(_SET_DIFFERENCE_TRANSLATION)
        normalized_char = char
        if char in const.unicode_operators:
            normalized_char = const.unicode_operators[char]
        elif char in const.plus_minus_operators or (
            not char.isascii()
            and unicodedata.decomposition(char).startswith(("<super>", "<sub>"))
        ):
            # unidecode would turn "±" into "+-" and "x²" into "x2" (i.e. 2*x). The
            # formula editor writes exponents and subscripts with "^" and "_".
            raise HasInvalidSymbolError(char, source.raw_offset_at(index))
        # Single-char codepoints only; multi-char keys like "cup" are unidecoded
        # character-by-character (a no-op for ASCII).
        elif char not in const.set_operators:
            greek_normalized = greek_unicode_transform(char)
            normalized_char = full_unidecode(greek_normalized)
            # unidecode uses "[?]" for characters it doesn't know, which would
            # otherwise be misreported as set notation.
            if normalized_char == "[?]" and char != normalized_char:
                raise HasInvalidSymbolError(char, source.raw_offset_at(index))
            if formula_editor and greek_normalized != char:
                normalized_char = f" {' '.join(normalized_char)} "

        return normalized_char

    return source.map_chars(normalize_char)


def _validate_multiplication(source: _MappedText) -> None:
    """Reject multiplication signs that normalization would turn into exponentiation."""
    for left_index, left in enumerate(source.chars):
        if left.value != "*":
            continue

        if not (right := source.next_non_whitespace(left_index + 1)) or right[1] != "*":
            continue
        right_index, _ = right

        left_offset = left.raw_offset
        right_offset = source.raw_offset_at(right_index)
        if source.raw_text[right_offset] != "*":
            raise HasInvalidExpressionError(right_offset)
        if source.raw_text[left_offset] != "*":
            raise HasInvalidExpressionError(left_offset)
        if right_index > left_index + 1:
            raise HasInvalidExpressionError(left_offset)


def _validate_adjacent_numbers(source: _MappedText) -> None:
    """Reject numeric tokens that implicit multiplication would silently combine."""
    previous_number_end: tuple[int, int] | None = None
    try:
        for offset, token in source.tokenize():
            if token.type != NUMBER:
                previous_number_end = None
                continue

            if token.start == previous_number_end:
                raise HasInvalidExpressionError(source.raw_offset_at(offset))

            previous_number_end = token.end
    except TokenError:
        # The normal parsing path will report incomplete token streams.
        return


def _validate_and_rewrite_source(
    source: _MappedText,
    *,
    allow_complex: bool,
    allow_sets: bool,
) -> _MappedText:
    _validate_multiplication(source)

    escape = next((char for char in source.chars if char.value == "\\"), None)
    if escape is not None:
        raise HasEscapeError(escape.raw_offset)
    comment = next((char for char in source.chars if char.value == "#"), None)
    if comment is not None:
        raise HasCommentError(comment.raw_offset)
    for left, middle, right in zip(
        source.chars,
        source.chars[1:],
        source.chars[2:],
        strict=False,
    ):
        if left.value == middle.value == right.value == "*":
            raise HasInvalidExpressionError(left.raw_offset)
    if not allow_sets and any(
        char.value in r"[]{}∪∩&|"  # ruff:ignore[ambiguous-unicode-character-string]
        for char in source.chars
    ):
        raise HasSetNotationError

    def rewrite_exponents(index: int, char: str) -> str:
        previous = source.chars[index - 1].value if index > 0 else None
        following = (
            source.chars[index + 1].value if index + 1 < len(source.chars) else None
        )
        if char == "^":
            return "**"
        if (
            previous is not None
            and previous.isdecimal()
            and char in "eE"
            and following is not None
            and following in "+-"
        ):
            return f"*{char}"
        if (
            not allow_complex
            and previous is not None
            and previous.isdecimal()
            and char in "jJ"
            and (
                following is None or not following.isascii() or not following.isalnum()
            )
        ):
            return f"*{char}"
        return char

    source = source.map_chars(rewrite_exponents)
    _validate_adjacent_numbers(source)
    return source


def _evaluate_with_source(
    expr: str,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool = False,
    allow_sets: bool = False,
    simplify_expression: bool = True,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str | CodeType]:
    """Evaluate a SymPy expression string with a given set of locals.

    Returns:
        A tuple of the SymPy expression and the code that was used to generate it.

    """
    source = _validate_and_rewrite_source(
        _normalize_unicode_source(
            _MappedText.from_raw_text(expr), allow_sets=allow_sets
        ),
        allow_complex=allow_complex,
        allow_sets=allow_sets,
    )
    powered_function_names = frozenset(
        name
        for name in const.functions_with_exponents
        if (builtin := const.functions.get(name) or const.trig_functions.get(name))
        is not None
        and locals_for_eval["functions"].get(name) is builtin
    )
    if powered_function_names:
        _validate_function_exponents_source(
            source, powered_function_names, allow_complex=allow_complex
        )
        source = _rewrite_parenthesized_powered_functions_source(
            source, powered_function_names
        )
    return _evaluate_normalized_source(
        source,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        resolved_name_overrides=resolved_name_overrides,
    )


def _evaluate_normalized_source(
    source: _MappedText,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool,
    allow_sets: bool,
    simplify_expression: bool,
    allow_extra_symbols: bool,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str | CodeType]:
    normalized_expr = source.text()

    local_dict: DICT = {
        k: v
        for inner_dict in locals_for_eval.values()
        for k, v in cast(SympyMapT, inner_dict).items()
    }

    # Keep mutations made during one parse from affecting later parses.
    global_dict = dict(const.sympy_globals)

    transformations = (
        *sympy_parser.standard_transformations,
        sympy_parser.implicit_multiplication_application,
    )
    if allow_sets:
        transformations = (
            _unmangle_infix_binops_transformation(const.set_operators.keys()),
            _set_literal_transformation,
            _set_operation_transformation,
            _interval_transformation,
            *transformations,
        )
    else:
        # check for open intervals
        transformations = (
            _err_on_transform(_interval_transformation, HasSetNotationError),
            *transformations,
        )

    try:
        code = sympy_parser.stringify_expr(
            normalized_expr, local_dict, global_dict, transformations
        )
    except (TokenError, IndexError) as exc:
        # SymPy can raise IndexError on malformed token streams for some invalid
        # inputs instead of a cleaner TokenError. Treat those the same way so the
        # caller receives a normal syntax error rather than an unexpected error.
        raise HasParseError(-1) from exc

    # First do AST check, mainly for security
    parsed_locals_to_eval: LocalsForEval = {
        "functions": locals_for_eval["functions"].copy(),
        "variables": locals_for_eval["variables"].copy(),
        "helpers": locals_for_eval["helpers"].copy(),
    }

    # Add locals that appear after sympy stringification
    # This check is only for safety, so won't change what gets parsed
    parsed_locals_to_eval["functions"].update(
        Integer=sympy.Integer,
        Symbol=sympy.Symbol,
        Float=sympy.Float,
        Interval=sympy.Interval,
        Union=sympy.Union,
        Intersection=sympy.Intersection,
        Complement=sympy.Complement,
    )

    parsed_locals_to_eval["variables"].update(
        I=sympy.I,
        oo=sympy.oo,
    )

    resolved_names = global_dict | local_dict
    if resolved_name_overrides is not None:
        resolved_names.update(resolved_name_overrides)
    try:
        expression_ast, set_operations = _ast_check_str(
            code,
            parsed_locals_to_eval,
            allow_sets=allow_sets,
            resolved_names=resolved_names,
        )
        _validate_ast_structure(
            expression_ast,
            locals_for_eval,
            allow_extra_symbols=allow_extra_symbols,
        )
    except (HasArgumentTypeError, HasFunctionArityError) as exc:
        exc.offset = _resolve_error_offset(source, exc.fn)
        raise
    except (HasInvalidFunctionError, FunctionNameWithoutArgumentsError) as exc:
        exc.offset = _resolve_error_offset(source, exc.text)
        raise
    except HasInvalidSymbolError as exc:
        exc.offset = _resolve_invalid_symbol_offset(source, exc.symbol)
        raise
    except HasInvalidExpressionError as exc:
        exc.offset = _resolve_ast_error_offset(source, code, exc.offset)
        raise
    except HasParseError as exc:
        # SyntaxError positions refer to generated code, not the submitted source.
        exc.offset = -1
        raise

    evaluation_code: str | CodeType = code
    if not simplify_expression:
        if allow_sets:
            set_operation_transformer = _SetOperationTransformer(
                set_operations,
                local_dict.keys() | global_dict.keys(),
            )
            expression_ast = cast(
                ast.Expression,
                set_operation_transformer.visit(expression_ast),
            )
            # These names are introduced after validating the user-provided AST so
            # custom functions cannot replace the generated set operations.
            local_dict.update(set_operation_transformer.evaluation_locals)
        expression_ast = cast(
            ast.Expression,
            sympy_parser.EvaluateFalseTransformer().visit(expression_ast),
        )
        evaluation_code = compile(
            ast.fix_missing_locations(expression_ast), "<string>", "eval"
        )

    # Now that it's safe, get sympy expression
    try:
        res = sympy_parser.eval_expr(evaluation_code, local_dict, global_dict)
    except TypeError as exc:
        # SymPy may detect some invalid operand combinations only during evaluation.
        offset = _resolve_evaluation_type_error_offset(source, exc)
        if offset is not None:
            raise HasParseError(offset) from exc
        raise BaseSympyError from exc
    except Exception as exc:
        raise BaseSympyError from exc

    # Finally, validate the result.
    try:
        sympy_check(
            res,
            locals_for_eval,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_extra_symbols=allow_extra_symbols,
            check_evaluated_complex=not simplify_expression and not allow_complex,
        )
    except HasInvalidSymbolError as exc:
        exc.offset = _resolve_invalid_symbol_offset(source, exc.symbol)
        raise

    return res, evaluation_code


def evaluate_with_source(
    expr: str,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool = False,
    allow_sets: bool = False,
    simplify_expression: bool = True,
    allow_extra_symbols: bool = False,
) -> tuple[sympy.Expr, str | CodeType]:
    """Evaluate a SymPy expression string and return its value and source code."""
    return _evaluate_with_source(
        expr,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
    )


def convert_string_to_sympy(
    expr: str,
    variables: Iterable[str] | None = None,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    custom_functions: Iterable[str] | None = None,
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
) -> sympy.Expr:
    """
    Convert a string to a SymPy expression, with optional restrictions on
    the variables and functions that can be used. If the string is invalid,
    raise an exception with a message that can be displayed to the user.

    Parameters:
        expr: The string to convert to a SymPy expression.
        variables: A list of variable names that are allowed in the expression.
        allow_hidden: Whether to allow hidden variables (like pi and e).
        allow_complex: Whether to allow complex numbers (like i).
        allow_trig_functions: Whether to allow trigonometric functions.
        simplify_expression: Whether to simplify the expression during conversion by evaluating it.
        custom_functions: A list of custom function names that are allowed in the expression.
        assumptions: A dictionary of assumptions for variables in the expression.
        allow_extra_symbols: Whether to allow symbols not listed in `variables`. Useful for
            inferring the variables of an expression from its free symbols.

    Examples:
        >>> convert_string_to_sympy("n * sin(7*m) + m**2 * cos(6*n)", variables=["m", "n"])
        n * sympy.sin(m * 7) + m * m * sympy.cos(n * 6)
        >>> convert_string_to_sympy("-infty")
        -sympy.oo
        >>> convert_string_to_sympy("z**2 + y - x", variables=["x", "y", "z"], allow_complex=True, assumptions={"x": {"positive": False}, "z": {"complex": True}})

    Returns:
        A sympy expression.
    """
    return convert_string_to_sympy_with_source(
        expr,
        variables=variables,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_complex=allow_complex,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
        custom_functions=custom_functions,
        assumptions=assumptions,
        allow_extra_symbols=allow_extra_symbols,
    )[0]


def _build_locals_for_eval(
    variables: Iterable[str] | None = None,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: Iterable[str] | None = None,
    assumptions: AssumptionsDictT | None = None,
) -> LocalsForEval:
    """Validate question configuration and build the evaluation namespace.

    Returns:
        The configured functions, variables, and helpers available to the parser.

    Raises:
        HasInvalidAssumptionError: If the assumptions are not valid.
        HasConflictingVariableError: If the variable names conflict with existing names.
        HasConflictingFunctionError: If the function names conflict with existing names.
    """
    # Check assumptions are all made about valid variables only
    if assumptions is not None:
        unbound_variables = assumptions.keys() - set(
            variables if variables is not None else []
        )
        if unbound_variables:
            raise HasInvalidAssumptionError(
                f"Assumptions for variables that are not present: {','.join(unbound_variables)}"
            )

    # Check user-defined names are valid
    name_validation = _validate_and_normalize_names(
        variables if variables is not None else [],
        custom_functions if custom_functions is not None else [],
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    if isinstance(name_validation, _NameValidationFailure):
        if name_validation.variable_conflicts:
            raise HasConflictingVariableError(
                f"Conflicting variable name(s): {', '.join(name_validation.variable_conflicts)}"
            )
        raise HasConflictingFunctionError(
            f"Conflicting function name(s): {', '.join(name_validation.custom_function_conflicts)}"
        )

    # Create a whitelist of valid functions and variables (and a special flag
    # for numbers that are converted to sympy integers).
    locals_for_eval: LocalsForEval = {
        "functions": dict(const.functions),
        "variables": dict(const.variables),
        "helpers": dict(const.helpers),
    }

    if allow_hidden:
        locals_for_eval["variables"].update(const.hidden_variables)
    if allow_complex:
        locals_for_eval["variables"].update(const.complex_variables)
        if allow_hidden:
            locals_for_eval["variables"].update(const.hidden_complex_variables)

    if allow_trig_functions:
        locals_for_eval["functions"].update(const.trig_functions)

    if allow_sets:
        locals_for_eval["functions"].update(const.set_functions)

    for name, raw_name in name_validation.normalized_variables.items():
        var_assumptions = (assumptions and assumptions.get(raw_name)) or {}
        locals_for_eval["variables"][name] = sympy.Symbol(name, **var_assumptions)

    for name in name_validation.normalized_custom_functions:
        locals_for_eval["functions"][name] = cast(
            Callable[..., Any], sympy.Function(name)
        )

    return locals_for_eval


def _convert_source_to_sympy_with_source(
    source: _MappedText | None,
    expr: str,
    variables: Iterable[str] | None = None,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    custom_functions: Iterable[str] | None = None,
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
    locals_for_eval: LocalsForEval | None = None,
) -> tuple[sympy.Expr, str | CodeType]:
    """Convert a raw or normalized source to a SymPy expression and its code."""
    if locals_for_eval is None:
        locals_for_eval = _build_locals_for_eval(
            variables,
            allow_hidden=allow_hidden,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_functions,
            assumptions=assumptions,
        )

    if source is None:
        return _evaluate_with_source(
            expr,
            locals_for_eval,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            simplify_expression=simplify_expression,
            allow_extra_symbols=allow_extra_symbols,
            resolved_name_overrides=resolved_name_overrides,
        )
    return _evaluate_normalized_source(
        source,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        resolved_name_overrides=resolved_name_overrides,
    )


def convert_string_to_sympy_with_source(
    expr: str,
    variables: Iterable[str] | None = None,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    custom_functions: Iterable[str] | None = None,
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
) -> tuple[sympy.Expr, str | CodeType]:
    """Convert a string to a SymPy expression and return its source code."""
    return _convert_source_to_sympy_with_source(
        None,
        expr,
        variables,
        allow_hidden=allow_hidden,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
        custom_functions=custom_functions,
        assumptions=assumptions,
        allow_extra_symbols=allow_extra_symbols,
    )


def point_to_error(expr: str, ind: int, w: int = 5) -> str:
    """Generate a string with a pointer to error in expr with index ind.

    If ind is -1, returns the full expression without a caret pointer.

    Returns:
        A string with the error location in the expression.
    """
    if ind == -1:
        return html.escape(expr)

    left_context = re.split(r"[\r\n]", expr[max(0, ind - w) : ind])[-1]
    right_context = re.split(r"[\r\n]", expr[ind : ind + w], maxsplit=1)[0]
    w_left = "".join("\t" if char == "\t" else " " for char in left_context)
    w_right = " " * len(right_context)
    initial = html.escape(left_context + right_context)
    return f"{initial}\n{w_left}^{w_right}"


def find_symbol_offset(expr: str, symbol: str) -> int:
    """Return an approximate offset for symbol in expr for caret rendering."""
    pattern = re.compile(rf"(?<!\w){re.escape(symbol)}(?!\w)")
    ind = -1
    for match in pattern.finditer(expr):
        ind = match.start()
    if ind != -1:
        return ind
    return expr.rfind(symbol)


_EVALUATION_TYPE_ERROR_PATTERN = re.compile(
    r"(unsupported operand type\(s\)|wrong number of arguments) for (?P<operator>[^:]+):"
)


def _resolve_evaluation_type_error_offset(
    source: _MappedText, exc: TypeError
) -> int | None:
    match = _EVALUATION_TYPE_ERROR_PATTERN.search(str(exc))
    if match is None:
        return None

    # for some TypeErrors, both the op and magic-method are provided, e.g `...for ** or pow():...`
    # see https://chromium.googlesource.com/external/github.com/python/cpython/+/refs/tags/v3.7.17/Objects/abstract.c
    # line 925 for an example.
    names = match.group("operator").replace("()", "").split(" or ")
    raw_offsets = _find_error_offsets(source, *names)
    if not raw_offsets:
        return None
    return raw_offsets.pop() if len(raw_offsets) == 1 else -1


def _resolve_error_offset(source: _MappedText, *names: str) -> int:
    raw_offsets = _find_error_offsets(source, *names)
    return raw_offsets.pop() if len(raw_offsets) == 1 else -1


def _find_error_offsets(source: _MappedText, *names: str) -> set[int]:
    candidates = set(names)
    aliases = tuple(
        alias
        for alias, transformed_operator in const.set_operator_desugars.items()
        if transformed_operator in candidates
    )
    candidates.update(aliases)
    raw_offsets: set[int] = set()
    try:
        for token_offset, token in source.tokenize():
            if token.string in candidates or (
                token.type == NAME
                and _split_mangled_binop(aliases, token.string) is not None
            ):
                raw_offsets.add(source.raw_offset_at(token_offset))
    except TokenError:
        return set()
    return raw_offsets


def _resolve_invalid_symbol_offset(source: _MappedText, symbol: str) -> int | None:
    raw_offsets = _find_error_offsets(source, symbol)
    if raw_offsets:
        return max(raw_offsets)
    offset = find_symbol_offset(source.text(), symbol)
    return source.raw_offset_at(offset) if offset != -1 else None


def _resolve_ast_error_offset(source: _MappedText, code: str, offset: int) -> int:
    # AST columns count UTF-8 bytes within a row. Only unchanged tokens in
    # single-line ASCII code have an unambiguous correspondence to the source.
    if "\n" in code or "\r" in code or not code.isascii():
        return -1
    try:
        source_tokens = [
            (offset, token)
            for offset, token in source.tokenize()
            if token.string.strip()
        ]
        code_tokens = [
            token
            for token in generate_tokens(StringIO(code).readline)
            if token.string.strip()
        ]
    except TokenError:
        return -1
    if [(token.type, token.string) for _, token in source_tokens] != [
        (token.type, token.string) for token in code_tokens
    ]:
        return -1
    for (source_offset, _), token in zip(source_tokens, code_tokens, strict=True):
        if token.start[1] == offset:
            return source.raw_offset_at(source_offset)
    return -1


def sympy_to_json(
    a: sympy.Expr | sympy.Set | sympy.Tuple,
    *,
    allow_complex: bool = True,
    allow_trig_functions: bool = True,
    allow_sets: bool = False,
) -> SympyJson:
    """Convert a SymPy expression to a JSON-seralizable dictionary.

    Returns:
        A JSON-serializable representation of the SymPy expression.

    Raises:
        HasSetNotationError: If the expression is a set and `allow_sets` is `False`.
        ValueError: If the expression contains a SymPy tuple.
    """
    if a.has(sympy.Tuple):
        raise ValueError(
            "SymPy Tuple values are not supported by PrairieLearn serialization. Use separate inputs for point coordinates."
        )

    if isinstance(a, sympy.Set) and not allow_sets:
        raise HasSetNotationError

    # Get list of variables in the sympy expression
    variables = list(map(str, a.free_symbols))

    # Get reserved variables for custom function parsing
    reserved = get_builtin_constants(
        allow_complex=allow_complex, allow_hidden=True
    ) | get_builtin_functions(
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    assumptions_dict = {
        str(variable): variable.assumptions0 for variable in a.free_symbols
    }

    # Don't check for conflicts here, that happens in parsing.
    function_atoms = a.atoms(sympy.Function)
    functions_set = {str(func_obj.func) for func_obj in function_atoms}
    legacy_custom_function_overrides = {
        name
        for func_obj in function_atoms
        if _allows_legacy_custom_function_override(name := str(func_obj.func))
        and func_obj.func != const.set_functions[name]
    }
    custom_functions = list(
        (functions_set - reserved) | legacy_custom_function_overrides
    )

    return {
        "_type": "sympy",
        "_value": _SympyJsonStrPrinter(allow_complex=allow_complex).doprint(a),
        "_variables": variables,
        "_assumptions": assumptions_dict,
        "_custom_functions": custom_functions,
    }


def json_to_sympy(
    sympy_expr_dict: SympyJson,
    *,
    allow_sets: bool = False,
    allow_complex: bool = True,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
) -> sympy.Expr:
    """Convert a json-seralizable dictionary created by [sympy_to_json][prairielearn.sympy_utils.sympy_to_json] to a SymPy expression.

    Returns:
        A SymPy expression.

    Raises:
        ValueError: If the input is not a valid SymPy JSON dict.
    """
    if "_type" not in sympy_expr_dict:
        raise ValueError("json must have key _type for conversion to sympy")
    if sympy_expr_dict["_type"] != "sympy":
        raise ValueError('json must have _type == "sympy" for conversion to sympy')
    if "_value" not in sympy_expr_dict:
        raise ValueError("json must have key _value for conversion to sympy")
    if "_variables" not in sympy_expr_dict:
        sympy_expr_dict["_variables"] = None

    variables = sympy_expr_dict["_variables"]
    # Older set-enabled submissions could contain scalar `x | y` or `x & y`.
    # Keep their variables untyped during validation so stored answers remain
    # renderable and gradable, while new text submissions use strict scalar types.
    result, _ = _convert_source_to_sympy_with_source(
        None,
        sympy_expr_dict["_value"],
        variables,
        allow_hidden=True,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
        custom_functions=sympy_expr_dict.get("_custom_functions"),
        assumptions=sympy_expr_dict.get("_assumptions"),
        resolved_name_overrides=(
            dict.fromkeys(variables) if allow_sets and variables is not None else None
        ),
    )
    return result


def try_parse_string_as_sympy(
    expr: str,
    variables: Iterable[str] | None,
    *,
    allow_complex: bool = False,
    allow_hidden: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: list[str] | None = None,
    # Retained for backwards compatibility with existing callers.
    imaginary_unit: str | None = None,  # ruff:ignore[unused-function-argument]
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> SympyParseResult:
    """Try to parse expr as a SymPy expression.

    Returns:
        A parsed SymPy expression on success, or a formatted error message on failure.

    Example::

        result = try_parse_string_as_sympy("x + 1", ["x"])
        if isinstance(result, SympyParseFailure):
            print(result.error)
        else:
            print(result.expr)
    """
    try:
        parsed = convert_string_to_sympy(
            expr,
            variables,
            allow_hidden=allow_hidden,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_functions,
            simplify_expression=simplify_expression,
            assumptions=assumptions,
        )
    except Exception as exc:
        return _parse_failure_from_exception(expr, exc, allow_complex=allow_complex)
    return SympyParseSuccess(parsed)


def _parse_failure_from_exception(
    raw_input: str, exc: Exception, *, allow_complex: bool
) -> SympyParseFailure:
    match exc:
        case HasFloatError():
            return SympyParseFailure(
                f"Your answer contains the floating-point number {exc.n}. "
                f"All numbers must be expressed as integers (or ratios of integers)."
            )
        case HasComplexError():
            err_string = [
                "Your answer contains a complex number. ",
                "All numbers must be expressed as integers (or ratios of integers). ",
            ]

            if allow_complex:
                err_string.append(
                    "To include a complex number in your expression, write it as the product "
                    "of an integer with the imaginary unit <code>i</code> or <code>j</code>."
                )

            return SympyParseFailure("".join(err_string))
        case HasSetNotationError():
            return SympyParseFailure(
                "Your answer contains set notation, but set notation is not allowed for this question."
            )
        case HasInvalidExpressionError():
            if exc.offset == -1:
                return SympyParseFailure("Your answer has an invalid expression.")
            return SympyParseFailure(
                f"Your answer has an invalid expression. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasInvalidFunctionError():
            if exc.offset == -1:
                return SympyParseFailure(
                    f'Your answer calls an invalid function "{exc.text}".'
                )
            return SympyParseFailure(
                f'Your answer calls an invalid function "{exc.text}". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case FunctionNameWithoutArgumentsError():
            if exc.offset == -1:
                return SympyParseFailure(
                    f'Your answer mentions the function "{exc.text}" without applying it to anything.'
                )
            return SympyParseFailure(
                f'Your answer mentions the function "{exc.text}" without '
                "applying it to anything. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasInvalidSymbolError():
            offset = (
                exc.offset
                if exc.offset is not None
                else find_symbol_offset(raw_input, exc.symbol)
            )
            return SympyParseFailure(
                f'Your answer refers to an invalid symbol "{exc.symbol}". '
                f"<br><br><pre>{point_to_error(raw_input, offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasArgumentTypeError():
            error_text = (
                f"Your answer provides the wrong types to {exc.fn}. "
                f"It was expecting {exc.format_allowable_types()}, but got a {exc.got} "
                f"for argument #{exc.arg_idx + 1} instead."
            )
            if exc.offset != -1:
                return SympyParseFailure(
                    f"{error_text} <br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                    "Note that the location of the syntax error is approximate."
                )
            return SympyParseFailure(error_text)
        case HasFunctionArityError():
            error_text = f"Your answer provides the wrong number of arguments to '{exc.fn}', expected {exc.expected}."
            if exc.offset != -1:
                return SympyParseFailure(
                    f"{error_text} <br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                    "Note that the location of the syntax error is approximate."
                )
            return SympyParseFailure(error_text)
        case HasParseError():
            # Special case where there is no error offset to point at. In practice, this is almost always a missing closing
            # parenthesis that SymPy only catches at the end of parsing, so try to give a slightly more helpful error message.
            if exc.offset == -1:
                return SympyParseFailure(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
            return SympyParseFailure(
                f"Your answer has a syntax error. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasEscapeError():
            return SympyParseFailure(
                f'Your answer must not contain the character "\\". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasCommentError():
            return SympyParseFailure(
                f'Your answer must not contain the character "#". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasConflictingVariableError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. "
                "The variable list contains a name that conflicts with a built-in constant. "
                "Please contact the course staff."
            )
        case HasConflictingFunctionError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. "
                "The custom function list contains a name that conflicts with a built-in function. "
                "Please contact the course staff."
            )
        case HasInvalidAssumptionError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. Please contact the course staff."
            )
        case _:
            return SympyParseFailure(
                f"Unexpected error: {exc}. Please contact the course staff."
            )


@dataclass(frozen=True, slots=True)
class _SymbolicInputNormalizationError(BaseSympyError):
    message: str


@dataclass(frozen=True, slots=True)
class SymbolicSubmissionParseSuccess:
    expr: sympy.Expr | Literal[""]
    json: SympyJson | Literal[""]


type _SymbolicInputNormalizationResult = _MappedText | SympyParseFailure
type SymbolicSubmissionParseResult = SymbolicSubmissionParseSuccess | SympyParseFailure


_PLUS_MINUS_LATEX_PATTERN = re.compile(r"\\pm(?![a-zA-Z])|\+[{}]*-")


def _restore_plus_minus_source(source: _MappedText, latex: str) -> _MappedText | None:
    r"""Restore formula-editor ``+-`` sequences that came from ``\pm``."""
    from_plus_minus = [
        match.group(0).startswith("\\")
        for match in _PLUS_MINUS_LATEX_PATTERN.finditer(latex)
    ]
    matches = list(re.finditer(r"\+-", source.text()))
    if len(matches) != len(from_plus_minus):
        return None
    if not any(from_plus_minus):
        return source

    return source.apply_edits(
        source.edit(match.start(), match.end(), "±")
        for match, is_plus_minus in zip(matches, from_plus_minus, strict=True)
        if is_plus_minus
    )


def _delete_literal(source: _MappedText, literal: str) -> _MappedText:
    return source.apply_edits(
        source.edit(match.start(), match.end(), "")
        for match in re.finditer(re.escape(literal), source.text())
    )


def _replace_editor_operators(
    source: _MappedText,
) -> _MappedText:
    text = source.text()
    edits: list[_MappedEdit] = []
    index = 0
    while index < len(text):
        if text.startswith("-:", index):
            edits.append(source.edit(index, index + 2, "/"))
            index += 2
            continue
        if text.startswith(" ** ", index) and (
            source.raw_char_at(index + 1) == "*"
            and source.raw_char_at(index + 2) == "*"
        ):
            edits.append(source.edit(index + 2, index + 3, ""))
            index += 4
            continue
        index += 1
    return source.apply_edits(edits)


def _build_formula_editor_tokens(
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> list[str]:
    tokens = list(
        chain(
            const.standard_operators,
            get_builtin_functions(
                allow_trig_functions=allow_trig_functions,
                allow_sets=allow_sets,
            ),
            custom_functions,
            variables,
        )
    )
    tokens.extend(
        decoded
        for token in tokens
        if (decoded := greek_unicode_transform(token)) and decoded != token
    )
    return [token for token in tokens if len(token) > 1 and token != "**"]


def _merge_spaced_source(source: _MappedText, tokens: Sequence[str]) -> _MappedText:
    spaced = sorted((" ".join(token) for token in tokens), key=len, reverse=True)

    edits: list[_MappedEdit] = []
    text = source.text()
    index = 0
    while index < len(text):
        for spaced_token in spaced:
            if text.startswith(spaced_token, index):
                end = index + len(spaced_token)
                edits.append(_MappedEdit(index, end, source.chars[index:end:2]))
                index = end
                break
        else:
            index += 1
    return source.apply_edits(edits)


def _add_multiplication_spaces_source(
    source: _MappedText, protected_tokens: Sequence[str]
) -> _MappedText:
    text = source.text()
    protected_positions: set[int] = set()
    for token in protected_tokens:
        if not re.search(r"\d", token):
            continue
        for match in re.finditer(re.escape(token), text):
            protected_positions.update(range(match.start(), match.end()))

    return source.apply_edits(
        source.edit(curr_index, curr_index, " ")
        for curr_index, (prev, curr) in enumerate(pairwise(source.chars), start=1)
        if prev.value.isalpha()
        and curr.value.isdigit()
        and curr_index not in protected_positions
    )


_TRAILING_IDENTIFIER_PATTERN = re.compile(r"[A-Za-z_]\w*$")


def _name_tokens_by_offset(source: _MappedText) -> dict[int, str]:
    names: dict[int, str] = {}
    try:
        for offset, token in source.tokenize():
            if token.type == NAME:
                names[offset] = token.string
    except TokenError:
        pass
    return names


def _is_implicit_multiplication_paren(
    text: str,
    argument_start: int,
    argument_end: int,
    function_names: frozenset[str],
) -> bool:
    """
    Whether a "(" after an argument multiplies it rather than calling a function
    or grouping an exponent.

    Returns:
        True if the argument ends with a number, a closing bracket, or a name
        that isn't a function.
    """
    # An empty candidate provides no left-hand factor for implicit multiplication.
    if argument_end == argument_start:
        return False

    # Isolate the final identifier before checking its last character. This keeps
    # digit-suffixed function names such as atan2 from looking like numbers.
    name_start = argument_end
    while name_start > argument_start and (
        text[name_start - 1].isalnum() or text[name_start - 1] == "_"
    ):
        name_start -= 1
    name = _TRAILING_IDENTIFIER_PATTERN.search(text, name_start, argument_end)

    # Known functions consume the "(" as a call; all other names multiply the
    # parenthesized factor.
    if name is not None:
        return name.group(0) not in function_names

    # Known digit-suffixed functions were handled above, so a remaining digit
    # ends a numeric argument before the next implicitly multiplied factor.
    if text[argument_end - 1].isdigit():
        return True

    # A closing delimiter completes a grouped argument, making the following
    # "(" the start of a new implicitly multiplied factor.
    return text[argument_end - 1] in ")]}"


@lru_cache(maxsize=128)
def _bare_function_token_pattern(
    function_names: frozenset[str], powered_function_names: frozenset[str]
) -> re.Pattern[str]:
    names = sorted(function_names, key=len, reverse=True)
    powered_names = sorted(powered_function_names, key=len, reverse=True)
    powered_pattern = (
        r"|(?P<powered_function>(?<![A-Za-z_])(?:"
        + "|".join(map(re.escape, powered_names))
        + r")(?=\^|\*\*))"
        if powered_names
        else ""
    )
    return re.compile(
        r"(?P<function>(?<![A-Za-z_])(?:"
        + "|".join(map(re.escape, names))
        + r")\s+(?=[^\s(]))"
        + powered_pattern
        + r"|(?P<token>\*+|[()\[\]{}+\-/,^%])"
    )


_POWERED_FUNCTION_EXPONENT_PATTERN = re.compile(
    r"(?:\^|\*\*)\s*(?:\(\s*[1-9][0-9]*\s*\)|[1-9][0-9]*)"
)
_PARENTHESIZED_POWERED_FUNCTION_PATTERN = re.compile(
    rf"(?<![A-Za-z_])(?P<function>{'|'.join(sorted(const.functions_with_exponents))})"
    r"\s*(?P<exponent>\*\*\s*(?:\(\s*[1-9][0-9]*\s*\)|[1-9][0-9]*))\s*(?=\()"
)


def _wrap_bare_function_arguments_source(
    source: _MappedText,
    function_names: frozenset[str],
    powered_function_names: frozenset[str],
) -> _MappedText:
    if not function_names:
        return source
    text = source.text()
    pattern = _bare_function_token_pattern(function_names, powered_function_names)
    # Paired insertions place "(" before ")" at the same index for empty arguments.
    insertions: list[_MappedEdit] = []
    # Only the first bare function at a given nesting depth can claim the next
    # implicit multiplication boundary; any later one is inside its argument.
    pending_bare_argument_starts: dict[int, int] = {}
    pending_powered_arguments: set[int] = set()

    def wrap_pending_argument(depth: int, end: int) -> None:
        start = pending_bare_argument_starts.pop(depth, None)
        pending_powered_arguments.discard(depth)
        if start is None or not (argument := source.next_non_whitespace(start)):
            return
        argument_start, _ = argument
        argument_end = end
        while argument_end > argument_start and text[argument_end - 1].isspace():
            argument_end -= 1
        insertions.extend((
            source.edit(
                start,
                start,
                "(",
                anchor=min(argument_start, len(source.chars) - 1),
            ),
            source.edit(
                argument_end,
                argument_end,
                ")",
                anchor=max(argument_end - 1, argument_start),
            ),
        ))

    depth = 0
    last_function_argument_start = -1
    unary_power_sign_start = -1
    for match in pattern.finditer(text):
        if match.lastgroup in ("function", "powered_function"):
            # The editor separates trig functions from their validated exponent with a space.
            function_name = match.group(0).strip()
            prefix_start = match.start()
            while prefix_start > 0 and (
                text[prefix_start - 1].isalnum() or text[prefix_start - 1] == "_"
            ):
                prefix_start -= 1
            if _TRAILING_IDENTIFIER_PATTERN.search(text, prefix_start, match.start()):
                continue
            if function_name in powered_function_names and (
                exponent := _POWERED_FUNCTION_EXPONENT_PATTERN.match(text, match.end())
            ):
                if argument := source.next_non_whitespace(exponent.end()):
                    last_function_argument_start, argument_char = argument
                    if argument_char != "(":
                        pending_bare_argument_starts.setdefault(
                            depth, last_function_argument_start
                        )
                    elif depth in pending_bare_argument_starts:
                        pending_powered_arguments.add(depth)
                continue
            last_function_argument_start = match.end()
            pending_bare_argument_starts.setdefault(depth, last_function_argument_start)
            continue

        token = match.group(0)
        match token:
            case "^" | "**":
                next_char = source.next_non_whitespace(match.end())
                unary_power_sign_start = (
                    next_char[0] if next_char and next_char[1] in "+-" else -1
                )
            case "(" if match.start() == last_function_argument_start:
                depth += 1
            case "(" | "*":
                start = pending_bare_argument_starts.get(depth)
                if start is not None and (
                    argument := source.next_non_whitespace(start)
                ):
                    argument_start, _ = argument
                    argument_end = match.start()
                    while (
                        argument_end > argument_start
                        and text[argument_end - 1].isspace()
                    ):
                        argument_end -= 1
                    if token == "*" or _is_implicit_multiplication_paren(
                        text, argument_start, argument_end, function_names
                    ):
                        wrap_pending_argument(depth, argument_end)
                if token == "(":
                    depth += 1
            case "[" | "{":
                depth += 1
            case ")" | "]" | "}":
                if depth in pending_powered_arguments:
                    wrap_pending_argument(depth, match.start())
                else:
                    pending_bare_argument_starts.pop(depth, None)
                depth -= 1
            case "-" if (
                match.start() == last_function_argument_start
                and not source.raw_char_at(match.start()).isascii()
            ):
                pass
            case "+" | "-" if match.start() == unary_power_sign_start:
                pass
            case "+" | "-" | "/" | "," | "%":
                if depth in pending_powered_arguments:
                    wrap_pending_argument(depth, match.start())
                else:
                    pending_bare_argument_starts.pop(depth, None)
            case _:
                pass

    for pending_depth in sorted(pending_powered_arguments):
        wrap_pending_argument(pending_depth, len(text))

    return source.apply_edits(insertions, sort_by_start=True)


def _format_formula_editor_source(
    source: _MappedText,
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    powered_function_names: frozenset[str],
    allow_trig_functions: bool,
    allow_complex: bool,
    allow_sets: bool,
) -> _MappedText:
    source = _delete_literal(_delete_literal(source, "{:"), ":}")
    source = _replace_editor_operators(source)
    known_tokens = _build_formula_editor_tokens(
        variables,
        custom_functions,
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    )
    source = _merge_spaced_source(source, known_tokens)
    if powered_function_names:
        _validate_function_exponents_source(
            source, powered_function_names, allow_complex=allow_complex
        )
    source = _add_multiplication_spaces_source(source, known_tokens)
    function_names = frozenset(
        greek_unicode_transform(name)
        for name in (
            get_builtin_callable_functions(
                allow_trig_functions=allow_trig_functions,
                allow_sets=allow_sets,
            )
            | set(custom_functions)
        )
    )
    return _wrap_bare_function_arguments_source(
        source, function_names, powered_function_names
    )


def _inverse_trig_name(function_name: str) -> str | None:
    inverse_name = f"a{function_name}"
    return inverse_name if inverse_name in const.trig_functions else None


def _validate_function_exponents_source(
    source: _MappedText,
    powered_function_names: frozenset[str],
    *,
    allow_complex: bool,
) -> None:
    text = source.text()
    if not any(name in text for name in powered_function_names):
        return
    if "^" not in text and "**" not in text:
        return

    try:
        tokens = [
            token
            for _, token in source.tokenize()
            if token.string and not token.string.isspace()
        ]
    except TokenError:
        return

    def token_text_at(idx: int) -> str:
        return tokens[idx].string if 0 <= idx < len(tokens) else ""

    for index, token in enumerate(tokens[:-1]):
        if (
            token.type != NAME
            or token.string not in powered_function_names
            or tokens[index + 1].string not in ("^", "**")
        ):
            continue

        exponent_index = index + 2
        parenthesized = (
            exponent_index < len(tokens) and tokens[exponent_index].string == "("
        )
        if parenthesized:
            exponent_index += 1

        exponent = tokens[exponent_index] if exponent_index < len(tokens) else None
        literal = (
            re.match(r"[1-9][0-9]*", exponent.string)
            if exponent is not None and exponent.type == NUMBER
            else None
        )
        suffix = exponent.string[literal.end() :] if literal and exponent else ""
        next_token = (
            tokens[exponent_index + 1] if exponent_index + 1 < len(tokens) else None
        )
        suffix_is_argument = not parenthesized and (
            (len(suffix) > 1 and suffix[0] in "eE" and suffix[1] in "+-")
            or (
                suffix in ("j", "J")
                and not allow_complex
                and (
                    next_token is None
                    or exponent is None
                    or exponent.end != next_token.start
                    or not next_token.string[0].isascii()
                    or not next_token.string[0].isalnum()
                )
            )
        )
        valid = literal is not None and (not suffix or suffix_is_argument)
        cursor = exponent_index + 1
        if parenthesized:
            valid = valid and token_text_at(cursor) == ")"
            cursor += 1
        if not suffix_is_argument:
            valid = valid and token_text_at(cursor) not in ("^", "**", "!")
        if valid:
            continue

        inverse_name = _inverse_trig_name(token.string)
        inverse_hint = (
            f" For the inverse function, use <code>{inverse_name}(x)</code>."
            if inverse_name is not None
            else ""
        )
        raise _SymbolicInputNormalizationError(
            f"The exponent on <code>{token.string}</code> must be a positive integer literal "
            f"(for example, <code>{token.string}^2(x)</code>).{inverse_hint}"
        )


def _rewrite_parenthesized_powered_functions_source(
    source: _MappedText, powered_function_names: frozenset[str]
) -> _MappedText:
    text = source.text()
    name_tokens: dict[int, str] | None = None
    calls: dict[int, re.Match[str]] = {}
    for match in _PARENTHESIZED_POWERED_FUNCTION_PATTERN.finditer(text):
        if match.group("function") not in powered_function_names:
            continue
        start = match.start("function")
        if start and text[start - 1].isalnum():
            if name_tokens is None:
                name_tokens = _name_tokens_by_offset(source)
            if name_tokens.get(start) != match.group("function"):
                continue
        calls[match.end()] = match
    if not calls:
        return source

    edits: list[_MappedEdit] = []
    openings: list[int] = []
    for index, char in enumerate(text):
        if char == "(":
            openings.append(index)
        elif char == ")" and openings:
            opening = openings.pop()
            if call := calls.get(opening):
                exponent = call.group("exponent")
                if exponent[-1].isdigit():
                    exponent = f"**({exponent[2:].strip()})"
                edits.extend((
                    source.edit(call.start(), call.start(), "("),
                    source.edit(call.end("function"), opening, ""),
                    source.edit(index + 1, index + 1, f"{exponent})", anchor=index),
                ))

    return source.apply_edits(edits, sort_by_start=True)


_ABSOLUTE_VALUE_PATTERN = re.compile(
    r"(\|\s*[a-zA-Z0-9(+\-]([^|]*[a-zA-Z0-9!)])\s*\|)|(\|\s*[a-zA-Z0-9]\s*\|)"
)


def _convert_absolute_values_source(
    source: _MappedText, *, allow_sets: bool
) -> _MappedText:
    text = source.text()
    edits: list[_MappedEdit] = []
    bar_pattern = re.compile(r"\|")
    search_from = 0
    preceding_bars: list[int] = []
    while match := _ABSOLUTE_VALUE_PATTERN.search(text, search_from):
        preceding_bars.extend(
            bar_match.start()
            for bar_match in bar_pattern.finditer(text, search_from, match.start())
        )
        content = text[match.start() + 1 : match.end() - 1]
        if allow_sets and "," in content:
            preceding_bars.append(match.start())
            search_from = match.start() + 1
            continue

        edits.extend((
            source.edit(match.start(), match.start() + 1, "abs("),
            source.edit(match.end() - 1, match.end(), ")"),
        ))
        # Parentheses let nested matches keep their original source indices.
        text = text[: match.start()] + f"({content})" + text[match.end() :]
        search_from = preceding_bars.pop() if preceding_bars else match.start()

    if not allow_sets and "|" in text:
        raise _SymbolicInputNormalizationError(
            f"The absolute value bars in your answer are mismatched or ambiguous: <code>{html.escape(source.raw_text)}</code>."
        )
    return source.apply_edits(edits, sort_by_start=True)


def _normalize_symbolic_input(
    text: str,
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    formula_editor: bool,
    latex: str | None,
    allow_trig_functions: bool,
    allow_complex: bool,
    allow_sets: bool,
) -> _MappedText:
    """Normalize a symbolic-input submission in its required transformation order."""
    source = _MappedText.from_raw_text(text)
    if formula_editor and latex is not None:
        restored = _restore_plus_minus_source(source, latex)
        if restored is None:
            raise _SymbolicInputNormalizationError(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
        source = restored
    source = _normalize_unicode_source(
        source, formula_editor=formula_editor, allow_sets=allow_sets
    )
    powered_function_names = frozenset(
        get_builtin_callable_functions(
            allow_trig_functions=allow_trig_functions, allow_sets=allow_sets
        )
        & const.functions_with_exponents
    )
    if formula_editor:
        source = _format_formula_editor_source(
            source,
            variables,
            custom_functions,
            powered_function_names=powered_function_names,
            allow_trig_functions=allow_trig_functions,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
        )
    if powered_function_names and not formula_editor:
        _validate_function_exponents_source(
            source, powered_function_names, allow_complex=allow_complex
        )
    source = _convert_absolute_values_source(source, allow_sets=allow_sets)
    source = _validate_and_rewrite_source(
        source,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
    )
    if powered_function_names:
        source = _rewrite_parenthesized_powered_functions_source(
            source, powered_function_names
        )
    return source


def _try_normalize_symbolic_input(
    text: str,
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    formula_editor: bool,
    latex: str | None,
    allow_trig_functions: bool,
    allow_complex: bool,
    allow_sets: bool,
) -> _SymbolicInputNormalizationResult:
    """Normalize a submission, returning existing user-facing parse failures."""
    try:
        return _normalize_symbolic_input(
            text,
            variables,
            custom_functions,
            formula_editor=formula_editor,
            latex=latex,
            allow_trig_functions=allow_trig_functions,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
        )
    except _SymbolicInputNormalizationError as exc:
        return SympyParseFailure(exc.message)
    except Exception as exc:
        return _parse_failure_from_exception(text, exc, allow_complex=allow_complex)


def try_parse_symbolic_submission(
    submission: str | None,
    variables: Iterable[str] | None,
    *,
    formula_editor: bool = False,
    formula_editor_latex: str | None = None,
    allow_blank: bool = False,
    blank_value: str = "0",
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: Sequence[str] = (),
    # Retained for backwards compatibility with existing callers.
    imaginary_unit: str | None = None,  # ruff:ignore[unused-function-argument]
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> SymbolicSubmissionParseResult:
    """Normalize, parse, and serialize a symbolic element submission."""
    if submission is None:
        return SympyParseFailure("No submitted answer.")

    variable_list = list(variables or ())
    custom_function_list = list(custom_functions)
    try:
        locals_for_eval = _build_locals_for_eval(
            variable_list,
            allow_hidden=True,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_function_list,
            assumptions=assumptions,
        )
    except Exception as exc:
        return _parse_failure_from_exception(
            submission, exc, allow_complex=allow_complex
        )

    normalized = _try_normalize_symbolic_input(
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

    source: _MappedText | None = normalized
    expression = submission
    if all(char.value.isspace() for char in normalized.chars):
        if not allow_blank:
            return SympyParseFailure("No submitted answer.")
        if not blank_value.strip():
            return SymbolicSubmissionParseSuccess("", "")
        source = None
        expression = blank_value

    try:
        parsed, _ = _convert_source_to_sympy_with_source(
            source,
            expression,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            simplify_expression=simplify_expression,
            locals_for_eval=locals_for_eval,
        )
    except Exception as exc:
        return _parse_failure_from_exception(
            expression, exc, allow_complex=allow_complex
        )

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


def validate_string_as_sympy(
    expr: str,
    variables: Iterable[str] | None,
    *,
    allow_sets: bool = False,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: list[str] | None = None,
    imaginary_unit: str | None = None,
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> str | None:
    """Try to parse expr as a SymPy expression.

    Returns:
        `None` if the expression is valid, and an error message otherwise.
    """
    result = try_parse_string_as_sympy(
        expr,
        variables,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_complex=allow_complex,
        allow_trig_functions=allow_trig_functions,
        custom_functions=custom_functions,
        imaginary_unit=imaginary_unit,
        simplify_expression=simplify_expression,
        assumptions=assumptions,
    )

    if isinstance(result, SympyParseFailure):
        return result.error

    return None


def get_items_list(items_string: str | None) -> list[str]:
    """Return a list of items from a comma-separated string."""
    if items_string is None:
        return []

    return list(map(str.strip, items_string.split(",")))


def _set_literal_transformation(
    tokens: list[TOKEN], _local_dict: DICT, _global_dict: DICT
) -> list[TOKEN]:
    """A SymPy token transformation that rewrites set literals to FiniteSet calls."""
    if not tokens:
        return tokens

    set_start = (NAME, "FiniteSet"), (OP, "(")
    set_end = (OP, ")")
    out: list[TOKEN] = []
    depth = 0

    for token in tokens:
        _, text = token
        if text == "{":
            out.extend(set_start)
            depth += 1
        elif text == "}":
            if depth <= 0:
                raise TokenError("too many closing braces")
            out.append(set_end)
            depth -= 1
        else:
            out.append(token)

    if depth != 0:
        raise TokenError("set notation is incomplete")

    return out


def _err_on_transform(trans: TRANS, exc: type[BaseSympyError]) -> TRANS:
    @wraps(trans)
    def _raise_on_transform(
        in_tokens: list[TOKEN], local_dict: DICT, global_dict: DICT
    ) -> list[TOKEN]:
        out_tokens = trans(in_tokens, local_dict, global_dict)
        if out_tokens != in_tokens:
            raise exc()
        return out_tokens

    return _raise_on_transform


def _interval_transformation(
    tokens: list[TOKEN], _local_dict: DICT, _global_dict: DICT
) -> list[TOKEN]:
    """A SymPy token transformation that interprets mathematical intervals like `(-inf, 0]` or `[pi/2, pi]`

    Returns:
        A transformed sequence of SymPy tokens.
    """
    if not tokens:
        return tokens

    set_literal_openers = {"(", "[", "{"}
    set_literal_closers = {")", "]", "}"}

    def _seek_comma_or_closer(start_index: int) -> tuple[bool, list[TOKEN], int, TOKEN]:
        operand, depth = [], 0
        for i, token in enumerate(tokens[start_index:], start=start_index):
            _, text = token
            if text in set_literal_openers:
                depth += 1
            elif text in set_literal_closers:
                if depth == 0:
                    return True, operand, i, token
                depth -= 1
            elif text == "," and depth == 0:
                return False, operand, i, token
            operand.append(token)
        raise TokenError("interval notation is incomplete")

    set_notation_only_tokens = {"[", "]", "{", "}", "|", "&"}
    set_fn_names = const.set_functions.keys() | set_notation_only_tokens

    def _contains_set_notation(tokens: list[TOKEN]) -> bool:
        return any((typ == NAME and text in set_fn_names) for typ, text in tokens)

    def rewrite_interval(start_index: int) -> tuple[tuple[TOKEN, ...], int] | None:
        _, start_text = tokens[start_index]
        if start_text not in ("(", "[") or (
            start_index > 0 and tokens[start_index - 1][0] == NAME
        ):
            return None

        # consume until the first top-level comma or closing bracket.
        closed, left_side, mid_index, _comma = _seek_comma_or_closer(start_index + 1)
        if closed:
            return None

        # consume until the matching top-level closing bracket.
        closed, right_side, end_index, (_, end_text) = _seek_comma_or_closer(
            mid_index + 1
        )
        if not closed:
            raise TokenError("interval contains more than one separator")

        if _contains_set_notation(left_side) or _contains_set_notation(right_side):
            raise TokenError("interval endpoints cannot contain set notation")

        return (
            (NAME, "Interval"),
            (OP, "("),
            *left_side,
            (OP, ","),
            *right_side,
            (OP, ","),
            (NAME, "True" if start_text == "(" else "False"),
            (OP, ","),
            (NAME, "True" if end_text == ")" else "False"),
            (OP, ")"),
        ), end_index

    result: list[TOKEN] = []
    index = 0
    while index < len(tokens):
        rewritten = rewrite_interval(index)
        if rewritten is None:
            result.append(tokens[index])
            index += 1
        else:
            interval_tokens, end_index = rewritten
            result.extend(interval_tokens)
            index = end_index + 1
    return result


def _split_mangled_binop(binops: Sequence[str], text: str) -> tuple[str, str] | None:
    r"""Returns (op, num_text) if text is <op>\d+"""
    if text not in binops:
        stripped = text.rstrip(string.digits)
        if stripped in binops:
            return stripped, text[len(stripped) :]
    return None


def _unmangle_infix_binops_transformation(binop_literals: Iterable[str]) -> TRANS:
    """Return a token transform that splits infix operator names from suffix digits.

    SymPy's tokenizer treats strings like ``U2`` or ``cup3`` as a single ``NAME``
    token. PrairieLearn uses this transform to recover the operator literal and
    the trailing numeric suffix as separate tokens, so later parsing steps can
    interpret set-union/set-intersection input from the formula editor without
    exposing parser internals to students.
    """
    bin_lit_set = tuple(binop_literals)

    def _infix_binop_unmangler(
        tokens: list[TOKEN], _local_dict: DICT, _global_dict: DICT
    ) -> list[TOKEN]:
        out = []
        for typ, text in tokens:
            if typ == NAME:
                split = _split_mangled_binop(bin_lit_set, text)
                if split is not None:
                    op, num = split
                    out.extend(((OP, op), (NUMBER, num)))
                    continue
            out.append((typ, text))
        return out

    return _infix_binop_unmangler


def _set_operation_transformation(
    tokens: list[TOKEN], _local_dict: DICT, _global_dict: DICT
) -> list[TOKEN]:
    """A SymPy token transformation that de-sugars set union/intersection.

    Returns:
        A transformed sequence of SymPy tokens.
    """
    set_ops = const.set_operator_desugars
    return [
        (OP, set_ops[text]) if text in set_ops else (typ, text) for typ, text in tokens
    ]


def get_builtin_constants(
    *, allow_complex: bool = False, allow_hidden: bool = True
) -> set[str]:
    """Return the set of built-in constant names.

    Parameters:
        allow_complex: Whether to include complex number constants (i, j).
        allow_hidden: Whether to include sympy's longer name for constants.

    Returns:
        A set of built-in constant names.
    """
    names = set(const.variables.keys())
    if allow_complex:
        names |= const.complex_variables.keys()
    if allow_hidden:
        names.update(const.hidden_variables.keys())
    if allow_complex and allow_hidden:
        names.update(const.hidden_complex_variables.keys())
    return names


def get_builtin_callable_functions(
    *,
    allow_trig_functions: bool = True,
    allow_sets: bool = False,
    include_helpers: bool = True,
) -> set[str]:
    """Return the set of built-in callable function names.

    Parameters:
        allow_trig_functions: Whether to include trigonometric functions.
        allow_sets: Whether to include set constructors.
        include_helpers: Whether to include internal parsing helpers.

    Returns:
        A set of built-in callable function names.
    """
    names = set(const.functions)
    if include_helpers:
        names.update(const.helpers)
    if allow_trig_functions:
        names.update(const.trig_functions)
    if allow_sets:
        names.update(const.set_functions)
    return names


def get_builtin_functions(
    *, allow_trig_functions: bool = True, allow_sets: bool = False
) -> set[str]:
    """Return the set of built-in function and operator names.

    Parameters:
        allow_trig_functions: Whether to include trigonometric functions.
        allow_sets: Whether to include set operators and constructors.

    Returns:
        A set of built-in function and operator names.
    """
    names = get_builtin_callable_functions(
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    )
    if allow_sets:
        names |= const.set_operators.keys()
    return names


@dataclass(frozen=True, slots=True)
class _NameValidationSuccess:
    normalized_variables: FrozenDict[str, str]
    normalized_custom_functions: FrozenDict[str, str]


@dataclass(frozen=True, slots=True)
class _NameValidationFailure:
    variable_conflicts: tuple[str, ...]
    custom_function_conflicts: tuple[str, ...]


type _NameValidationResult = _NameValidationSuccess | _NameValidationFailure


def _validate_and_normalize_names(
    variables: Iterable[str],
    custom_functions: Iterable[str],
    *,
    allow_complex: bool,
    allow_hidden: bool,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> _NameValidationResult:
    """Validate that user-specified names don't conflict with built-in constants or functions.

    Parameters:
        variables: User-specified variable names.
        custom_functions: User-specified custom function names.
        allow_complex: Whether complex constants (i, j) are available.
        allow_hidden: Whether sympy's long-form names for constants are available.
        allow_sets: Whether set operations are available.
        allow_trig_functions: Whether trig functions are available.

    Returns:
        The normalized variable and custom function names, or all names that conflict with
        built-ins or each other.
    """
    builtins = get_builtin_functions(
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    ) | get_builtin_constants(
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
    )
    set_ops = tuple(const.set_operators.keys())

    def _conflicts(name: str) -> bool:
        if name in builtins:
            return True
        return allow_sets and _split_mangled_binop(set_ops, name) is not None

    valid_vars: dict[str, str] = {}
    conflict_vars: list[str] = []

    for raw in variables:
        sanitized = greek_unicode_transform(raw)
        if sanitized in valid_vars or _conflicts(sanitized):
            conflict_vars.append(raw)
        else:
            valid_vars[sanitized] = raw

    valid_fns: dict[str, str] = {}
    conflict_fns: list[str] = []
    for raw in custom_functions:
        sanitized = greek_unicode_transform(raw)
        if (
            sanitized in valid_vars
            or sanitized in valid_fns
            or (
                _conflicts(sanitized)
                and not _allows_legacy_custom_function_override(sanitized)
            )
        ):
            conflict_fns.append(raw)
        else:
            valid_fns[sanitized] = raw

    if conflict_vars or conflict_fns:
        return _NameValidationFailure(
            variable_conflicts=tuple(conflict_vars),
            custom_function_conflicts=tuple(conflict_fns),
        )

    return _NameValidationSuccess(
        normalized_variables=FrozenDict(valid_vars),
        normalized_custom_functions=FrozenDict(valid_fns),
    )


def validate_names_for_conflicts(
    element_name: str,
    variables: list[str],
    custom_functions: list[str],
    *,
    allow_complex: bool = False,
    allow_hidden_variables: bool = True,
    allow_trig_functions: bool = True,
    allow_sets: bool = False,
) -> None:
    """Validate that user-specified names don't conflict with built-in constants or functions.

    Parameters:
        element_name: Name of the element (for error messages).
        variables: User-specified variable names.
        custom_functions: User-specified custom function names.
        allow_complex: Whether complex constants (i, j) are available.
        allow_hidden_variables: Whether sympy's long-form names for constants are available.
        allow_sets: Whether set operations are available.
        allow_trig_functions: Whether trig functions are available.

    Raises:
        ValueError: If any names conflict with built-ins.
    """
    result = _validate_and_normalize_names(
        variables,
        custom_functions,
        allow_complex=allow_complex,
        allow_hidden=allow_hidden_variables,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    if isinstance(result, _NameValidationSuccess):
        return

    conflicts = result.variable_conflicts + result.custom_function_conflicts
    raise ValueError(
        f'Element "{element_name}" specifies names that conflict with built-ins: '
        f"{', '.join(conflicts)}. These are automatically available and should not be listed."
    )


def greek_unicode_transform(input_str: str) -> str:
    """Return input_str where all unicode greek letters are replaced by their spelled-out english names."""
    return input_str.translate(const.greek_alphabet)
