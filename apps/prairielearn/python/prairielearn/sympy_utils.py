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
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from enum import Enum
from functools import lru_cache, wraps
from io import StringIO
from tokenize import NAME, NUMBER, OP, TokenError, generate_tokens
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
from sympy.core.function import UndefinedFunction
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
class SymbolicSubmissionParseSuccess:
    expr: sympy.Expr | Literal[""]
    json: SympyJson | Literal[""]


type SymbolicSubmissionParseResult = SymbolicSubmissionParseSuccess | SympyParseFailure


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

    def _print_Exp1(self, expr: sympy.Basic) -> str:  # ruff:ignore[unused-method-argument, invalid-function-name]
        return "_Exp1"

    def _print_ImaginaryUnit(self, expr: sympy.Basic) -> str:  # ruff:ignore[unused-method-argument, invalid-function-name]
        if self.allow_complex:
            return "_ImaginaryUnit"
        return "I"

    def _print_EmptySet(self, expr: sympy.Set) -> str:  # ruff:ignore[unused-method-argument, invalid-function-name]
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

    def as_type_error(self) -> TypeError:
        # NOTE: must match format of `_TYPE_ERROR_OPERATOR_PATTERN`
        return TypeError(
            f"unsupported operand type(s) for {self.fn}: "
            f"argument #{self.arg_idx + 1} requires {self.format_allowable_types()}, not {self.got}"
        )


@dataclass
class HasFunctionArityError(BaseSympyError):
    fn: str
    provided: int
    expected: str
    offset: int = -1

    def as_type_error(self) -> TypeError:
        # NOTE: must match format of `_TYPE_ERROR_OPERATOR_PATTERN`
        return TypeError(
            f"wrong number of arguments for {self.fn}: "
            f"got {self.provided} but expected {self.expected}"
        )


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
        raise HasArgumentTypeError(fn_name, got, expecteds, arg_idx=arg_index)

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


def _normalize_expr(expr: str) -> tuple[str, list[int]]:
    """Normalize expr and build a mapping from normalized indices to original indices.

    Returns:
        A tuple of the normalized expression and, for each of its characters, the
        index of the character in expr that it came from.

    Raises:
        HasInvalidSymbolError: If expr contains a character that cannot be transliterated.
    """
    parts: list[str] = []
    offsets: list[int] = []
    for ind, char in enumerate(expr):
        normalized_char = char
        if char in const.unicode_operators:
            normalized_char = const.unicode_operators[char]
        elif char in const.plus_minus_operators or (
            not char.isascii()
            and unicodedata.decomposition(char).startswith(("<super>", "<sub>"))
        ):
            # unidecode would turn "±" into "+-" and "x²" into "x2" (i.e. 2*x). The
            # formula editor writes exponents and subscripts with "^" and "_".
            raise HasInvalidSymbolError(char)
        # Single-char codepoints only; multi-char keys like "cup" are unidecoded char-by-char (no-op for ASCII).
        elif char not in const.set_operators:
            normalized_char = full_unidecode(greek_unicode_transform(char))
            # unidecode uses "[?]" for characters it doesn't know, which would
            # otherwise be misreported as set notation.
            if normalized_char == "[?]" and char != normalized_char:
                raise HasInvalidSymbolError(char)

        parts.append(normalized_char)
        offsets.extend([ind] * len(normalized_char))
    return "".join(parts), offsets


# The lookahead allows overlapping pairs, so a Unicode sign after "**" is checked.
_MULTIPLICATION_PAIR_PATTERN = r"(?=(?P<left>\*)\s*(?P<right>\*))"


def _validate_multiplication(
    original_expr: str, normalized_expr: str, char_offsets: list[int]
) -> None:
    """Reject multiplication signs that normalization would turn into exponentiation."""
    for match in re.finditer(_MULTIPLICATION_PAIR_PATTERN, normalized_expr):
        left_offset = char_offsets[match.start("left")]
        right_offset = char_offsets[match.start("right")]
        if original_expr[right_offset] != "*":
            raise HasInvalidExpressionError(right_offset)
        if original_expr[left_offset] != "*":
            raise HasInvalidExpressionError(left_offset)
        if match.start("right") > match.end("left"):
            raise HasInvalidExpressionError(left_offset)


def _validate_adjacent_numbers(expr: str, char_offsets: list[int]) -> None:
    """Reject numeric tokens that implicit multiplication would silently combine."""
    line_offsets = [0]
    for line in expr.splitlines(keepends=True):
        line_offsets.append(line_offsets[-1] + len(line))

    previous_number_end: tuple[int, int] | None = None
    try:
        for token in generate_tokens(StringIO(expr).readline):
            if token.type != NUMBER:
                previous_number_end = None
                continue

            if token.start == previous_number_end:
                row, column = token.start
                offset = line_offsets[row - 1] + column
                raise HasInvalidExpressionError(char_offsets[offset])

            previous_number_end = token.end
    except TokenError:
        # The normal parsing path will report incomplete token streams.
        return


def _regex_sub_expr_and_map_offsets(
    expr: str, offsets: list[int], pattern: re.Pattern[str], replacement: str
) -> tuple[str, list[int]]:
    r"""Apply a regex substitution while keeping the offset map aligned.

    Returns:
        a tuple of the transformed expr and the new offset list

    Example:
        >>> import re
        >>> _regex_sub_expr_and_map_offsets(
        ...     "x^2",
        ...     [0, 1, 2],
        ...     re.compile(r"\\^"),
        ...     r"**",
        ... )
        ('x**2', [0, 1, 1, 2])
    """
    parts: list[str] = []
    new_offsets: list[int] = []
    last_end = 0

    for match in pattern.finditer(expr):
        parts.append(expr[last_end : match.start()])
        new_offsets.extend(offsets[last_end : match.start()])
        replacement_text = match.expand(replacement)
        parts.append(replacement_text)
        new_offsets.extend([offsets[match.start()]] * len(replacement_text))
        last_end = match.end()

    parts.append(expr[last_end:])
    new_offsets.extend(offsets[last_end:])
    return "".join(parts), new_offsets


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

    Raises:
        HasEscapeError: If the expression contains an escape character.
        HasCommentError: If the expression contains a comment character.
        HasInvalidExpressionError: If the expression contains "***", whitespace
            between two multiplication signs, or a unicode multiplication sign next
            to another multiplication sign.
        HasSetNotationError: If the expression contains interval or set characters.
        HasArgumentTypeError: If an expression is given the wrong types.
        HasFunctionArityError: If a function is given the wrong number of args.
        HasParseError: If the expression cannot be parsed.
        BaseSympyError: If the expression cannot be evaluated.
    """
    expr_to_normalize = (
        expr.translate(_SET_DIFFERENCE_TRANSLATION) if allow_sets else expr
    )
    normalized_expr, char_offsets = _normalize_expr(expr_to_normalize)
    _validate_multiplication(expr, normalized_expr, char_offsets)

    # Check for escape and comment characters after normalization, since some
    # unicode characters normalize to "#" or "\\". The offset map translates
    # back to the original string position in all cases.
    ind = normalized_expr.find("\\")
    if ind != -1:
        raise HasEscapeError(char_offsets[ind])
    ind = normalized_expr.find("#")
    if ind != -1:
        raise HasCommentError(char_offsets[ind])

    # Python would read "***" (e.g. the formula editor's \star) as "**" followed by
    # "*", and report the syntax error at an offset into SymPy's transformed code.
    if stars := re.search(r"\*{3,}", normalized_expr):
        raise HasInvalidExpressionError(char_offsets[stars.start()])

    # the only thing this can't catch is open intervals `(-, -)`, checked later
    if not allow_sets and any(
        token in normalized_expr
        for token in ("[", "]", "{", "}", "∪", "∩", "&", "|")  # ruff:ignore[ambiguous-unicode-character-string]
    ):
        raise HasSetNotationError

    # Replace '^' with '**' wherever it appears. In MATLAB, either can be used
    # for exponentiation. In Python, only the latter can be used.
    normalized_expr, char_offsets = _regex_sub_expr_and_map_offsets(
        normalized_expr, char_offsets, re.compile(r"\^"), r"**"
    )

    # Prevent Python from interpreting patterns like "2e+3" or "2e-3" as scientific
    # notation floats. When users write "2e+3", they likely mean "2*e + 3" (2 times
    # Euler's number plus 3), not 2000.0.
    normalized_expr, char_offsets = _regex_sub_expr_and_map_offsets(
        normalized_expr,
        char_offsets,
        re.compile(r"(\d)([eE])([+-])"),
        r"\1*\2\3",
    )

    # When complex numbers are not allowed, prevent Python from interpreting
    # patterns like "3j" or "3J" as complex literals. Convert "<digits>j" to "<digits>*j"
    # so that 'j' is treated as a variable instead. This fixes issue #13661.
    #
    # The negative lookahead (?![a-zA-Z0-9]) ensures we only match standalone "j"/"J".
    # Patterns like "3jn" are NOT transformed because Python tokenizes "3jn" as "3j"
    # (complex) + "n" regardless - they will still fail with HasComplexError.
    if not allow_complex:
        normalized_expr, char_offsets = _regex_sub_expr_and_map_offsets(
            normalized_expr,
            char_offsets,
            re.compile(r"(\d)([jJ])(?![a-zA-Z0-9])"),
            r"\1*\2",
        )

    _validate_adjacent_numbers(normalized_expr, char_offsets)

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

    try:
        resolved_names = global_dict | local_dict
        if resolved_name_overrides is not None:
            resolved_names.update(resolved_name_overrides)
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
        index = _find_type_error_offset(
            normalized_expr, char_offsets, exc.as_type_error()
        )
        if index != -1:
            exc.offset = index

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
        # SymPy raises TypeError for semantically invalid set operations that are
        # nonetheless syntactically valid (e.g. `{1, 2} / {3, 4}`, `sin((1, 3])`).
        # Because the AST check above already ran, TypeErrors here are expected to
        # come from SymPy's own type system, not from Python infrastructure bugs.
        index = _find_type_error_offset(normalized_expr, char_offsets, exc)
        if index != -1:
            raise HasParseError(index) from exc
        # if we can't localize the type error, report to staff.
        raise BaseSympyError from exc
    except Exception as exc:
        raise BaseSympyError from exc

    # Finally, validate the result.
    sympy_check(
        res,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_extra_symbols=allow_extra_symbols,
        check_evaluated_complex=not simplify_expression and not allow_complex,
    )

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


def _convert_string_to_sympy_with_source(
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
) -> tuple[sympy.Expr, str | CodeType]:
    """
    Convert a string to a sympy expression, with optional restrictions on
    the variables and functions that can be used. If the string is invalid,
    raise an exception with a message that can be displayed to the user.

    Returns:
        A tuple of the sympy expression and the source code that was used to generate it.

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
    conflict_vars, conflict_fns, valid_names = _build_name_conflict_data(
        variables if variables is not None else [],
        custom_functions if custom_functions is not None else [],
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    if conflict_vars:
        raise HasConflictingVariableError(
            f"Conflicting variable name(s): {', '.join(conflict_vars)}"
        )
    if conflict_fns:
        raise HasConflictingFunctionError(
            f"Conflicting function name(s): {', '.join(conflict_fns)}"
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

    for name, (is_var, raw_name) in valid_names.items():
        if is_var:
            var_assumptions = (assumptions and assumptions.get(raw_name)) or {}
            locals_for_eval["variables"][name] = sympy.Symbol(name, **var_assumptions)
        else:
            # Equivalent to `sympy.Function(name)`, but ty can't infer that it returns a
            # callable: https://github.com/astral-sh/ty/issues/2825
            locals_for_eval["functions"][name] = UndefinedFunction(name)

    # Do the conversion
    return _evaluate_with_source(
        expr,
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
    return _convert_string_to_sympy_with_source(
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

    w_left: str = " " * (ind - max(0, ind - w))
    w_right: str = " " * (min(ind + w, len(expr)) - ind)
    initial: str = html.escape(expr[ind - len(w_left) : ind + len(w_right)])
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


_TYPE_ERROR_OPERATOR_PATTERN = re.compile(
    r"(unsupported operand type\(s\)|wrong number of arguments) for (?P<operator>[^:]+):"
)


def _find_type_error_offset(expr: str, offsets: list[int], exc: TypeError) -> int:
    """Return an approximate offset for a SymPy TypeError in expr."""
    match = _TYPE_ERROR_OPERATOR_PATTERN.search(str(exc))
    if match is None:
        return -1

    # for some TypeErrors, both the op and magic-method are provided, e.g `...for ** or pow():...`
    # see https://chromium.googlesource.com/external/github.com/python/cpython/+/refs/tags/v3.7.17/Objects/abstract.c
    # line 925 for an example.
    candidate_operators = match.group("operator").replace("()", "").split(" or ")
    # account for de-sugaring
    candidate_operators.extend(
        alias
        for alias, transformed_operator in const.set_operator_desugars.items()
        if transformed_operator in candidate_operators
    )

    for candidate in candidate_operators:
        ind = find_symbol_offset(expr, candidate)
        if ind != -1:
            return offsets[ind]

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
    result, _ = _convert_string_to_sympy_with_source(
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
        expr_parsed = convert_string_to_sympy(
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
    except HasFloatError as exc:
        return SympyParseFailure(
            f"Your answer contains the floating-point number {exc.n}. "
            f"All numbers must be expressed as integers (or ratios of integers)."
        )
    except HasComplexError:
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
    except HasSetNotationError:
        return SympyParseFailure(
            "Your answer contains set notation, but set notation is not allowed for this question."
        )
    except HasInvalidExpressionError as exc:
        return SympyParseFailure(
            f"Your answer has an invalid expression. "
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasInvalidFunctionError as exc:
        return SympyParseFailure(
            f'Your answer calls an invalid function "{exc.text}". '
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except FunctionNameWithoutArgumentsError as exc:
        return SympyParseFailure(
            f'Your answer mentions the function "{exc.text}" without '
            "applying it to anything. "
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasInvalidSymbolError as exc:
        return SympyParseFailure(
            f'Your answer refers to an invalid symbol "{exc.symbol}". '
            f"<br><br><pre>{point_to_error(expr, find_symbol_offset(expr, exc.symbol))}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasArgumentTypeError as exc:
        error_text = (
            f"Your answer provides the wrong types to {exc.fn}. "
            f"It was expecting {exc.format_allowable_types()}, but got a {exc.got} "
            f"for argument #{exc.arg_idx + 1} instead."
        )
        if exc.offset != -1:
            return SympyParseFailure(
                f"{error_text} <br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        return SympyParseFailure(error_text)
    except HasFunctionArityError as exc:
        error_text = f"Your answer provides the wrong number of arguments to '{exc.fn}', expected {exc.expected}."
        if exc.offset != -1:
            return SympyParseFailure(
                f"{error_text} <br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        return SympyParseFailure(error_text)
    except HasParseError as exc:
        # Special case where there is no error offset to point at. In practice, this is almost always a missing closing
        # parenthesis that SymPy only catches at the end of parsing, so try to give a slightly more helpful error message.
        if exc.offset == -1:
            return SympyParseFailure(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
        return SympyParseFailure(
            f"Your answer has a syntax error. "
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasEscapeError as exc:
        return SympyParseFailure(
            f'Your answer must not contain the character "\\". '
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasCommentError as exc:
        return SympyParseFailure(
            f'Your answer must not contain the character "#". '
            f"<br><br><pre>{point_to_error(expr, exc.offset)}</pre>"
            "Note that the location of the syntax error is approximate."
        )
    except HasConflictingVariableError as exc:
        return SympyParseFailure(
            f"Question configuration error: {exc}. "
            "The variable list contains a name that conflicts with a built-in constant. "
            "Please contact the course staff."
        )
    except HasConflictingFunctionError as exc:
        return SympyParseFailure(
            f"Question configuration error: {exc}. "
            "The custom function list contains a name that conflicts with a built-in function. "
            "Please contact the course staff."
        )
    except HasInvalidAssumptionError as exc:
        return SympyParseFailure(
            f"Question configuration error: {exc}. Please contact the course staff."
        )
    except Exception as exc:
        return SympyParseFailure(
            f"Unexpected error: {exc}. Please contact the course staff."
        )

    return SympyParseSuccess(expr_parsed)


_PLUS_MINUS_LATEX_PATTERN = re.compile(r"\\pm(?![a-zA-Z])|\+[{}]*-")


def _restore_plus_minus(submission: str, latex: str) -> str | None:
    r"""
    Turn the "+-" that the formula editor writes for `\pm` back into "±".

    The editor's plain text uses "+-" for both `\pm` and a typed "+" followed by
    "-". Both appear in the same order in the submitted LaTeX, so the k-th "+-" in
    the plain text comes from the k-th `\pm` or "+-" in the LaTeX.

    Returns:
        The submission with "±" restored, or None if the two can't be matched up
    """
    from_plus_minus = [
        match.group(0).startswith("\\")
        for match in _PLUS_MINUS_LATEX_PATTERN.finditer(latex)
    ]
    parts = submission.split("+-")
    if len(parts) - 1 != len(from_plus_minus):
        return None
    if not any(from_plus_minus):
        return submission

    result = [parts[0]]
    for is_plus_minus, part in zip(from_plus_minus, parts[1:], strict=True):
        result.extend(("±" if is_plus_minus else "+-", part))
    return "".join(result)


def _format_submission_for_sympy(
    sub: str | None, *, allow_sets: bool = False
) -> tuple[str | None, str | None]:
    """
    Format submission to be compatible with SymPy.

    Converts absolute value bars to abs() function calls, handling nested cases.

    Examples:
        "|x|" becomes "abs(x)"
        "||x|+y|" becomes "abs(abs(x)+y)"

    Args:
        sub: The text submission to format
        allow_sets: If true, leave any residual ``|`` characters in place
            so the SymPy parser can interpret them as set-union operators.

    Returns:
        A tuple of (Formatted text with absolute value bars replaced by abs() calls, or None if input is None, and an error message if there is an error)
    """
    original_sub = sub
    if sub is None:
        return None, None

    # The formula editor writes \lvert, \rvert and \mid as U+2223 (DIVIDES).
    sub = sub.replace("∣", "|")  # ruff:ignore[ambiguous-unicode-character-string]

    pattern = re.compile(
        r"(\|\s*[a-zA-Z0-9(+\-]([^|]*[a-zA-Z0-9!)])\s*\|)|(\|\s*[a-zA-Z0-9]\s*\|)"
    )
    bar_pattern = re.compile(r"\|")
    search_from = 0
    preceding_bars: list[int] = []
    while match := pattern.search(sub, search_from):
        # Find matches of |...| where:
        # when ignoring spaces, it either:
        # - starts with letter/number/opening paren/plus/minus and ends with letter/number/closing/exclamation mark paren
        # - is a single leter/number
        # Retain passed bars so nested matches can resume from the nearest one
        # without repeatedly scanning the processed prefix.
        preceding_bars.extend(
            bar_match.start()
            for bar_match in bar_pattern.finditer(sub, search_from, match.start())
        )

        content = match.group(0)[1:-1]  # Strip the bars
        # When set notation is allowed, a comma inside the match means the
        # pipes are a union operator pair around an interval or finite set
        # (e.g. the middle pipes in ``[0,1] | (2,3) | [4,5]``), not an
        # absolute value.
        # TODO: This can skip min/max operators or other functions that contain commas.
        if allow_sets and "," in content:
            preceding_bars.append(match.start())
            search_from = match.start() + 1
            continue

        sub = sub[: match.start()] + f"abs({content})" + sub[match.end() :]
        search_from = preceding_bars.pop() if preceding_bars else match.start()

    if not allow_sets and "|" in sub:
        return (
            None,
            f"The absolute value bars in your answer are mismatched or ambiguous: <code>{original_sub}</code>.",
        )

    return sub, None


def _format_formula_editor_submission_for_sympy(
    sub: str | None,
    variables: list[str],
    custom_functions: list[str],
    *,
    allow_trig: bool,
    allow_sets: bool = False,
    latex: str | None = None,
) -> str | None:
    r"""
    Format raw formula editor input to be compatible with SymPy.

    The formula editor outputs text with several quirks that need correction:
    1. The formula editor serializes ``\pm`` as "+-", which is restored when raw
       LaTeX is provided
    2. Invisible "{:" and ":}" operators from LaTeX copy-paste
    3. Multi-character names are space-separated: "s i n" instead of "sin"
    4. Numbers after variables need spacing: "x2" should be "x 2" for multiplication

    Args:
        sub: Raw text from the formula editor
        allow_trig: Whether trig functions (sin, cos, etc.) are available
        variables: List of allowed variable names
        custom_functions: List of custom function names
        allow_sets: Whether set operators and constructors are available
        latex: Raw LaTeX from the formula editor

    Returns:
        Formatted text ready for SymPy parsing, or None if input is None or the
        text and LaTeX representations can't be matched
    """
    if sub is None:
        return None

    text = sub if latex is None else _restore_plus_minus(sub, latex)
    if text is None:
        return None

    # Remove invisible LaTeX formatting operators
    text = text.replace("{:", "").replace(":}", "")

    # The editor writes \div as "-:" and \ast as " ** ". Powers are always written
    # with "^", so " ** " can only be a multiplication.
    text = text.replace("-:", "/").replace(" ** ", " * ")

    # Build list of all multi-character tokens that should be recognized as units
    known_tokens = _build_known_tokens(
        variables, custom_functions, allow_trig=allow_trig, allow_sets=allow_sets
    )

    # Replace Greek unicode letters with spaced ASCII for consistent handling further on
    text = "".join(_greek_transform(char) for char in text)

    # Merge space-separated characters into proper tokens (e.g., "s i n" -> "sin")
    text = _merge_spaced_tokens(text, known_tokens)

    # Add spaces between letters and numbers for implicit multiplication,
    # but preserve tokens like "f2" that are custom function names
    text = _add_multiplication_spaces(text, known_tokens)

    function_names = frozenset(
        greek_unicode_transform(name)
        for name in (
            get_builtin_callable_functions(
                allow_trig_functions=allow_trig,
                allow_sets=allow_sets,
            )
            | set(custom_functions)
        )
    )
    text = _wrap_bare_function_arguments(text, function_names)

    return text


def _build_known_tokens(
    variables: list[str],
    custom_functions: list[str],
    *,
    allow_trig: bool,
    allow_sets: bool = False,
) -> list[str]:
    """
    Build a list of all multi-character tokens that should be recognized as single units.

    Returns:
        List of all multi-character tokens that should be recognized as single units.
    """
    # Include 1-letter tokens here since Greek letters might become multi-letter tokens when transformed
    tokens = (
        list(STANDARD_OPERATORS)
        + list(
            get_builtin_functions(
                allow_trig_functions=allow_trig,
                allow_sets=allow_sets,
            )
        )
        + custom_functions
        + variables
    )

    # Add transformed versions of Greek letters
    tokens += [
        greek_unicode_transform(token)
        for token in tokens
        if greek_unicode_transform(token) != token
    ]

    # Filter out single-letter tokens. The editor writes powers with "^", so merging
    # "* *" into "**" would only turn adjacent multiplication signs into a Python power.
    tokens = [token for token in tokens if len(token) > 1 and token != "**"]

    return tokens


def _greek_transform(text: str) -> str:
    """
    Replace Greek unicode letters with their English spelling and insert spaces around,
    every letter so that they are handled equivalently to letters already spelled in English.

    Example: "Α0x" becomes " A l p h a 0 x ", the same as if it was spelled out in the
    submission (and the consecutive processing steps will correct the spacing)

    Returns:
        The string with Greek unicode letters replaced by spaced-out English spelling
    """  # ruff:ignore[ambiguous-unicode-character-docstring]
    transformed = greek_unicode_transform(text)
    return (" " + " ".join(transformed) + " ") if transformed != text else text


def _merge_spaced_tokens(text: str, tokens: list[str]) -> str:
    """
    Replace space-separated versions of tokens with their unspaced form.

    Example: "s i n ( x )" becomes "sin ( x )"

    Returns:
        The text with spaced tokens merged
    """
    result = []
    i = 0
    n = len(text)

    # Precompute spaced forms and lengths
    spaced = [(token, " ".join(token), len(" ".join(token))) for token in tokens]

    # Sort by spaced_token length so longer tokens match first
    # e.g. "acosh" must be checked before "acos" to avoid partial matches.
    spaced.sort(key=lambda x: -x[2])

    while i < n:
        matched = False

        # Try each spaced token
        for token, spaced_token, length in spaced:
            if text.startswith(spaced_token, i):
                result.append(token)
                i += length
                matched = True
                break

        if not matched:
            result.append(text[i])
            i += 1

    return "".join(result)


def _add_multiplication_spaces(text: str, protected_tokens: list[str]) -> str:
    """
    Insert spaces between letter-digit pairs to indicate multiplication.

    Example: "x2" becomes "x 2"

    However, we preserve tokens that naturally contain digits (like "f2" for
    a custom function) by marking their character positions as protected.

    Returns:
        The text with multiplication spaces added
    """
    # Find all positions that are part of tokens containing digits
    protected_positions = set()
    for token in protected_tokens:
        if not re.search(r"\d", token):
            continue
        for match in re.finditer(re.escape(token), text):
            protected_positions.update(range(match.start(), match.end()))

    # Build result, inserting spaces where appropriate
    result = []
    for i, char in enumerate(text):
        result.append(char)

        # Check if we need a space after this character
        has_next = i + 1 < len(text)
        if not has_next:
            continue

        next_char = text[i + 1]
        next_position = i + 1

        # Insert space if: letter followed by digit, and next position is not protected
        if (
            char.isalpha()
            and next_char.isdigit()
            and next_position not in protected_positions
        ):
            result.append(" ")

    return "".join(result)


_TRAILING_IDENTIFIER_PATTERN = re.compile(r"[A-Za-z_]\w*$")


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
def _bare_function_token_pattern(function_names: frozenset[str]) -> re.Pattern[str]:
    """
    Match bare function starts and tokens that affect their argument boundaries.

    Returns:
        The compiled pattern, cached per set of function names
    """
    names = sorted(function_names, key=len, reverse=True)
    return re.compile(
        r"(?P<function>(?<![A-Za-z_])(?:"
        + "|".join(map(re.escape, names))
        + r")\s+(?=[^\s(]))|(?P<token>\*+|[()\[\]{}+\-/,])"
    )


def _wrap_bare_function_arguments(text: str, function_names: frozenset[str]) -> str:
    r"""
    Parenthesize unparenthesized function arguments that are followed by "*" or "(".

    The formula editor displays `{\ln 4}\cdot x` as ln(4)·x but submits it as
    "ln 4 * x". SymPy's implicit function application ends the argument at "+",
    "-", or "/", but not at "*", so it would parse this as ln(4x). It also can't
    end the argument at a "(" that multiplies it, so "ln 8(x+1)" is a syntax error.

    Example: "ln 4 * cot (9x)" becomes "ln (4) * cot (9x)", and "ln 8(x+1)"
    becomes "ln (8)(x+1)"

    Returns:
        The text with those arguments wrapped in parentheses
    """
    if not function_names:
        return text
    pattern = _bare_function_token_pattern(function_names)

    # Each "(" sorts before a ")" at the same index, which only happens for an
    # empty argument.
    insertions: list[tuple[int, str]] = []
    # Only the first bare function at a given nesting depth can claim the next
    # implicit multiplication boundary; any later one is inside its argument.
    pending_arguments: dict[int, int] = {}
    depth = 0
    for match in pattern.finditer(text):
        if match.lastgroup == "function":
            pending_arguments.setdefault(depth, match.end())
            continue

        token = match.group(0)
        match token:
            case "(" | "*":
                start = pending_arguments.get(depth)
                if start is not None:
                    argument_end = match.start()
                    while argument_end > start and text[argument_end - 1].isspace():
                        argument_end -= 1
                    if token == "*" or _is_implicit_multiplication_paren(
                        text, start, argument_end, function_names
                    ):
                        pending_arguments.pop(depth)
                        insertions.extend(((start, "("), (argument_end, ")")))
                if token == "(":
                    depth += 1
            case "[" | "{":
                depth += 1
            case ")" | "]" | "}":
                pending_arguments.pop(depth, None)
                depth -= 1
            case "+" | "-" | "/" | ",":
                pending_arguments.pop(depth, None)
            case _:
                pass

    result = []
    pos = 0
    for index, paren in sorted(insertions):
        result.extend((text[pos:index], paren))
        pos = index
    result.append(text[pos:])
    return "".join(result)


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
    imaginary_unit: str | None = None,
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> SymbolicSubmissionParseResult:
    """Normalize, parse, and serialize a symbolic element submission."""
    variable_list = list(variables or ())
    custom_function_list = list(custom_functions)
    if formula_editor:
        formatted_answer = _format_formula_editor_submission_for_sympy(
            submission,
            variable_list,
            custom_function_list,
            allow_trig=allow_trig_functions,
            allow_sets=allow_sets,
            latex=formula_editor_latex,
        )
        if submission is not None and formatted_answer is None:
            return SympyParseFailure(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
        submission = formatted_answer

    formatted, error = _format_submission_for_sympy(submission, allow_sets=allow_sets)
    if error is not None:
        return SympyParseFailure(error)
    if formatted is None:
        return SympyParseFailure("No submitted answer.")
    if not formatted.strip():
        if not allow_blank:
            return SympyParseFailure("No submitted answer.")
        formatted = blank_value
        if not formatted.strip():
            return SymbolicSubmissionParseSuccess("", "")

    result = try_parse_string_as_sympy(
        formatted,
        variable_list,
        allow_hidden=True,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        imaginary_unit=imaginary_unit,
        custom_functions=custom_function_list,
        simplify_expression=simplify_expression,
        assumptions=assumptions,
    )
    if isinstance(result, SympyParseFailure):
        return result

    try:
        submission_json = sympy_to_json(
            result.expr,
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
            f"$${sympy.latex(result.expr)}$$"
        )
    return SymbolicSubmissionParseSuccess(result.expr, submission_json)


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


def _try_rewrite_interval_literal(
    tokens: list[TOKEN], start_index: int
) -> tuple[tuple[TOKEN, ...] | None, int]:
    _, start_text = tokens[start_index]
    if start_text not in ("(", "["):
        return None, start_index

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

    # consume until the first top-level comma or closing bracket.
    closed, left_side, mid_index, _comma = _seek_comma_or_closer(start_index + 1)
    if closed:
        return None, start_index

    # consume until the matching top-level closing bracket.
    closed, right_side, end_index, (_, end_text) = _seek_comma_or_closer(mid_index + 1)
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
    result = []
    prev = None
    i = 0
    while i < len(tokens):
        token = tokens[i]
        if not prev or prev[0] != NAME:
            rewritten_tokens, end_index = _try_rewrite_interval_literal(tokens, i)
            if rewritten_tokens is not None:
                result.extend(rewritten_tokens)
                prev = tokens[end_index]
                i = end_index + 1
                continue

        result.append(token)
        prev = token
        i += 1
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


def _build_name_conflict_data(
    variables: Iterable[str],
    custom_functions: Iterable[str],
    *,
    allow_complex: bool,
    allow_hidden: bool,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> tuple[list[str], list[str], dict[str, tuple[bool, str]]]:
    """Validate that user-specified names don't conflict with built-in constants or functions.

    Parameters:
        element_name: Name of the element (for error messages).
        variables: User-specified variable names.
        custom_functions: User-specified custom function names.
        allow_complex: Whether complex constants (i, j) are available.
        allow_hidden: Whether sympy's long-form names for constants are available.
        allow_sets: Whether set operations are available.
        allow_trig_functions: Whether trig functions are available.

    Returns:
        A list of (var_names, fun_names, valid_sanitized_names) where var/fun_names conflict
        with builtins or themselves and valid_sanitized_names maps `sanitized_unique_name ->
        (was_variable, unsanitized)`.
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

    valid_names: dict[str, tuple[bool, str]] = {}
    conflict_vars: list[str] = []
    conflict_fns: list[str] = []

    for raw in variables:
        sanitized = greek_unicode_transform(raw)
        if sanitized in valid_names or _conflicts(sanitized):
            conflict_vars.append(raw)
        else:
            valid_names[sanitized] = (True, raw)

    for raw in custom_functions:
        sanitized = greek_unicode_transform(raw)
        if sanitized in valid_names or (
            _conflicts(sanitized)
            and not _allows_legacy_custom_function_override(sanitized)
        ):
            conflict_fns.append(raw)
        else:
            valid_names[sanitized] = (False, raw)

    return conflict_vars, conflict_fns, valid_names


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
    v_conflicts, f_conflicts, _valid = _build_name_conflict_data(
        variables,
        custom_functions,
        allow_complex=allow_complex,
        allow_hidden=allow_hidden_variables,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )
    conflicts = v_conflicts + f_conflicts
    if conflicts:
        raise ValueError(
            f'Element "{element_name}" specifies names that conflict with built-ins: '
            f"{', '.join(conflicts)}. These are automatically available and should not be listed."
        )


def greek_unicode_transform(input_str: str) -> str:
    """Return input_str where all unicode greek letters are replaced by their spelled-out english names."""
    return input_str.translate(const.greek_alphabet)
