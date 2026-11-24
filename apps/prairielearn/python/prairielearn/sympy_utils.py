"""Utility functions for parsing and evaluating SymPy expressions.

```python
from prairielearn.sympy_utils import ...
```
"""

import ast
import re
from collections.abc import Iterable, Mapping, Sequence
from contextlib import suppress
from types import CodeType
from typing import Any, TypeGuard

import sympy
from sympy.printing.str import StrPrinter

import prairielearn.internal.sympy as _plsympy
from prairielearn.internal.sympy.errors import (
    SYMPY_PARSE_ERROR_WITHOUT_LOCATION,
    BaseSympyError,
    FunctionNameWithoutArgumentsError,
    HasArgumentTypeError,
    HasCommentError,
    HasComplexError,
    HasConflictingFunctionError,
    HasConflictingVariableError,
    HasEscapeError,
    HasFloatError,
    HasFunctionArityError,
    HasInvalidAssumptionError,
    HasInvalidExpressionError,
    HasInvalidFunctionError,
    HasInvalidSymbolError,
    HasInvalidVariableError,
    HasParseError,
    HasSetNotationError,
)
from prairielearn.internal.sympy.set_expression import (
    SetParseFailure,
    SetParseResult,
    SetParseSuccess,
    SetSyntax,
)
from prairielearn.internal.sympy.types import (
    AssumptionsDictT,
    ASTSympyType,
    ASTWhiteListT,
    LocalsForEval,
    SymbolicSubmissionParseResult,
    SymbolicSubmissionParseSuccess,
    SympyFunctionMapT,
    SympyJson,
    SympyMapT,
    SympyParseFailure,
    SympyParseResult,
    SympyParseSuccess,
)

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
    "SetParseFailure",
    "SetParseResult",
    "SetParseSuccess",
    "SetSyntax",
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
    "is_representable_set",
    "is_sympy_json",
    "json_to_sympy",
    "point_to_error",
    "sympy_check",
    "sympy_to_json",
    "sympy_to_raw_mathjson",
    "try_parse_set_submission",
    "try_parse_string_as_sympy",
    "try_parse_symbolic_submission",
    "validate_names_for_conflicts",
    "validate_set_names",
    "validate_string_as_sympy",
]

STANDARD_OPERATORS = _plsympy.constants.standard_operators
SET_NOTATION_OPERATORS = _plsympy.constants.set_notation_operators
# Compatibility alias for code that previously accessed the container class.
_Constants = _plsympy.constants


def is_representable_set(
    value: sympy.Basic, *, syntax: SetSyntax = SetSyntax.TUPLE
) -> bool:
    """Return whether the set can round-trip through the dedicated set grammar."""
    return _plsympy.set_expression.is_representable_set(value, syntax=syntax)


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

    def _print_Tuple(self, expr: sympy.Tuple) -> str:  # ruff:ignore[invalid-function-name]
        args = ", ".join(self._print(arg) for arg in expr.args)
        return f"_pl_Tuple({args})"


class CheckAST(ast.NodeVisitor):
    def __init__(
        self,
        whitelist: ASTWhiteListT,
        variables: SympyMapT,
        functions: SympyFunctionMapT,
        *,
        allow_sets: bool = False,
        resolved_names: Mapping[str, Any] | None = None,
    ) -> None:
        self._checker = _plsympy.parser.SympyASTChecker(
            whitelist,
            variables,
            functions,
            allow_sets=allow_sets,
            resolved_names=resolved_names,
            visitor=self,
        )

    @property
    def whitelist(self) -> ASTWhiteListT:
        return self._checker.whitelist

    @whitelist.setter
    def whitelist(self, value: ASTWhiteListT) -> None:
        self._checker.whitelist = value

    @property
    def variables(self) -> SympyMapT:
        return self._checker.variables

    @variables.setter
    def variables(self, value: SympyMapT) -> None:
        self._checker.variables = value

    @property
    def functions(self) -> SympyFunctionMapT:
        return self._checker.functions

    @functions.setter
    def functions(self, value: SympyFunctionMapT) -> None:
        self._checker.functions = value

    @property
    def resolved_names(self) -> Mapping[str, Any]:
        return self._checker.resolved_names

    @resolved_names.setter
    def resolved_names(self, value: Mapping[str, Any]) -> None:
        self._checker.resolved_names = value

    @property
    def allow_sets(self) -> bool:
        return self._checker.allow_sets

    @allow_sets.setter
    def allow_sets(self, value: bool) -> None:
        self._checker.allow_sets = value

    def check_expression(self, expr: str) -> None:
        self._checker.check_expression(expr)

    def visit(self, node: ast.AST) -> ASTSympyType | None:
        return self._checker.visit(node)

    def is_name_of_function(self, node: ast.AST) -> bool:
        return self._checker.is_name_of_function(node)

    def get_parent_with_location(self, node: ast.AST) -> Any:
        return self._checker.get_parent_with_location(node)

    def visit_Expression(self, node: ast.Expression) -> ASTSympyType | None:
        return self._checker.visit_Expression(node)

    def visit_Constant(self, node: ast.Constant) -> ASTSympyType | None:
        return self._checker.visit_Constant(node)

    def visit_Name(self, node: ast.Name) -> ASTSympyType | None:
        return self._checker.visit_Name(node)

    def visit_Call(self, node: ast.Call) -> ASTSympyType | None:
        return self._checker.visit_Call(node)

    def visit_UnaryOp(self, node: ast.UnaryOp) -> ASTSympyType | None:
        return self._checker.visit_UnaryOp(node)

    def visit_BinOp(self, node: ast.BinOp) -> ASTSympyType | None:
        return self._checker.visit_BinOp(node)


def ast_check_str(
    expr: str, locals_for_eval: LocalsForEval, *, allow_sets: bool = False
) -> None:
    """Check the AST of the expression for security, whitelisting only certain nodes.

    This prevents the user from executing arbitrary code through `eval_expr`.
    """
    _plsympy.parser.ast_check_str(expr, locals_for_eval, allow_sets=allow_sets)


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
    return _plsympy.parser.sympy_check(
        expr,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_extra_symbols=allow_extra_symbols,
        check_evaluated_complex=check_evaluated_complex,
    )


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
    return _plsympy.parser.evaluate_raw(
        expr,
        locals_for_eval=locals_for_eval,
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


# TODO: build a partial TypedDict class to hold/pass these kwargs behind the scenes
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
    variables = tuple(variables) if variables is not None else ()
    functions = tuple(custom_functions) if custom_functions is not None else ()
    return _plsympy.parser.evaluate_raw(
        expr,
        variables=variables,
        allow_hidden=allow_hidden,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
        custom_functions=functions,
        assumptions=assumptions,
        allow_extra_symbols=allow_extra_symbols,
    )


def point_to_error(expr: str, ind: int, w: int = 5) -> str:
    """Generate a string with a pointer to error in expr with index ind.

    If ind is -1, returns the full expression without a caret pointer.

    Returns:
        A string with the error location in the expression.
    """
    return _plsympy.errors.point_to_error(expr, ind, w)


def find_symbol_offset(expr: str, symbol: str) -> int:
    """Return an approximate offset for symbol in expr for caret rendering."""
    return _plsympy.errors.find_symbol_offset(expr, symbol)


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
    """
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
        if _plsympy.names.allows_legacy_custom_function_override(
            name := str(func_obj.func)
        )
        and func_obj.func != _plsympy.constants.set_functions[name]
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
) -> sympy.Basic:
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
    locals_for_eval = _plsympy.names.build_locals_for_eval(
        variables or (),
        allow_hidden=True,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        custom_functions=sympy_expr_dict.get("_custom_functions", ()),
        assumptions=sympy_expr_dict.get("_assumptions"),
        additional_variables=(
            _plsympy.constants.serialized_named_sets if allow_sets else None
        ),
        additional_functions=_plsympy.constants.serialized_functions,
    )
    result, _ = _plsympy.parser.evaluate_raw(
        sympy_expr_dict["_value"],
        locals_for_eval=locals_for_eval,
        allow_hidden=True,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
        resolved_name_overrides=(
            dict.fromkeys(variables) if allow_sets and variables is not None else None
        ),
    )
    return result


def try_parse_set_submission(
    submission: str | None,
    variables: Iterable[str] | None,
    *,
    formula_editor: bool = False,
    formula_editor_latex: str | None = None,
    formula_editor_mathjson: str | None = None,
    allow_complex: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: Sequence[str] = (),
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
    syntax: SetSyntax = SetSyntax.TUPLE,
) -> SetParseResult:
    """Normalize, parse, evaluate, and serialize a set-only submission."""
    if submission is None or not submission.strip():
        return SetParseFailure("No submitted answer.")

    variable_list = list(variables or ())
    custom_function_list = list(custom_functions)
    try:
        _plsympy.set_expression.validate_names(variable_list, custom_function_list)
    except ValueError as exc:
        return SetParseFailure(str(exc))

    use_mathjson = bool(
        formula_editor and formula_editor_mathjson and formula_editor_mathjson.strip()
    )

    try:
        if use_mathjson:
            assert formula_editor_mathjson is not None
            parsed = _plsympy.parser.try_parse_mathjson_as_sympy(
                formula_editor_mathjson,
                formula_editor_latex or submission,
                variable_list,
                allow_hidden=True,
                allow_complex=allow_complex,
                allow_sets=True,
                allow_trig_functions=allow_trig_functions,
                custom_functions=custom_function_list,
                simplify_expression=simplify_expression,
                assumptions=assumptions,
                additional_variables=_plsympy.set_expression.NAMED_SETS,
                simplify_set_operations=False,
                allow_set_functions=False,
                delimited_syntax=syntax.value,
            )
            if isinstance(parsed, SympyParseFailure):
                return SetParseFailure(parsed.error)
            value = parsed.expr
        else:
            try:
                normalized = _plsympy.source.normalize_source(
                    submission,
                    variables=variable_list,
                    custom_functions=custom_function_list,
                    formula_editor=formula_editor,
                    formula_editor_latex=formula_editor_latex,
                    allow_trig_functions=allow_trig_functions,
                    allow_complex=allow_complex,
                    allow_sets=True,
                    interpret_absolute_values=True,
                )
            except Exception as exc:
                failure = _plsympy.errors.parse_failure_from_exception(
                    submission, exc, allow_complex=allow_complex
                )
                return SetParseFailure(failure.error)
            locals_for_eval = _plsympy.names.build_locals_for_eval(
                variable_list,
                allow_hidden=True,
                allow_complex=allow_complex,
                allow_sets=True,
                allow_trig_functions=allow_trig_functions,
                custom_functions=custom_function_list,
                assumptions=assumptions,
                additional_variables=_plsympy.set_expression.NAMED_SETS,
                allow_set_functions=False,
            )
            value, _structure = _plsympy.parser.evaluate_normalized(
                normalized,
                locals_for_eval,
                allow_complex=allow_complex,
                allow_sets=True,
                simplify_expression=simplify_expression,
                allow_extra_symbols=False,
                parser_start="set_start",
                simplify_set_operations=False,
                delimited_syntax=syntax.value,
            )
        if not isinstance(value, sympy.Set):
            return SetParseFailure("Your answer must be a set.")
        if not _plsympy.set_expression.is_representable_set(value, syntax=syntax):
            return SetParseFailure(
                "Your answer produces a set that this input cannot represent."
            )
        set_value = value
        result_json = sympy_to_json(
            set_value, allow_complex=allow_complex, allow_sets=True
        )
        json_to_sympy(
            result_json,
            allow_complex=allow_complex,
            allow_sets=True,
            simplify_expression=simplify_expression,
        )
    except BaseSympyError as exc:
        return SetParseFailure(
            _plsympy.set_expression.format_parse_error(
                submission, exc, allow_complex=allow_complex
            )
        )
    except (TypeError, ValueError):
        return SetParseFailure("Your answer contains an invalid set expression.")
    serialized_mathjson = formula_editor_mathjson if use_mathjson else None
    if formula_editor and serialized_mathjson is None:
        with suppress(TypeError):
            serialized_mathjson = _plsympy.mathjson.sympy_to_raw_mathjson(set_value)
    return SetParseSuccess(set_value, result_json, serialized_mathjson)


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
        return _plsympy.errors.parse_failure_from_exception(
            expr, exc, allow_complex=allow_complex
        )
    return SympyParseSuccess(parsed)


def try_parse_symbolic_submission(
    submission: str | None,
    variables: Iterable[str] | None,
    *,
    formula_editor: bool = False,
    formula_editor_latex: str | None = None,
    formula_editor_mathjson: str | None = None,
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
    """Normalize, parse, and serialize a symbolic element submission.

    When allow_blank is true, blank input uses blank_value, with an empty
    string preserving an empty answer.

    Returns:
        A parsed submission, an empty answer, or a formatted parse failure.
    """
    if submission is None:
        return SympyParseFailure("No submitted answer.")

    variable_list = list(variables or ())
    custom_function_list = list(custom_functions)
    try:
        locals_for_eval = _plsympy.names.build_locals_for_eval(
            variable_list,
            allow_hidden=True,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_function_list,
            assumptions=assumptions,
        )
    except Exception as exc:
        return _plsympy.errors.parse_failure_from_exception(
            submission, exc, allow_complex=allow_complex
        )

    use_mathjson = bool(
        formula_editor and formula_editor_mathjson and formula_editor_mathjson.strip()
    )
    if use_mathjson and submission.strip():
        assert formula_editor_mathjson is not None
        if formula_editor_latex and re.search(
            r"\\pm(?![a-zA-Z])", formula_editor_latex
        ):
            try:
                _plsympy.source.normalize_source(
                    submission,
                    variables=variable_list,
                    custom_functions=custom_function_list,
                    formula_editor=formula_editor,
                    formula_editor_latex=formula_editor_latex,
                    allow_trig_functions=allow_trig_functions,
                    allow_complex=allow_complex,
                    allow_sets=allow_sets,
                    interpret_absolute_values=True,
                )
            except Exception as exc:
                return _plsympy.errors.parse_failure_from_exception(
                    submission, exc, allow_complex=allow_complex
                )
        result = _plsympy.parser.try_parse_mathjson_as_sympy(
            formula_editor_mathjson,
            formula_editor_latex or submission,
            variable_list,
            allow_hidden=True,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_function_list,
            simplify_expression=simplify_expression,
            assumptions=assumptions,
        )
        if isinstance(result, SympyParseFailure):
            return result
        parsed = result.expr
    else:
        try:
            normalized = _plsympy.source.normalize_source(
                submission,
                variables=variable_list,
                custom_functions=custom_function_list,
                formula_editor=formula_editor,
                formula_editor_latex=formula_editor_latex,
                allow_trig_functions=allow_trig_functions,
                allow_complex=allow_complex,
                allow_sets=allow_sets,
                interpret_absolute_values=True,
            )
        except Exception as exc:
            return _plsympy.errors.parse_failure_from_exception(
                submission, exc, allow_complex=allow_complex
            )

        source = normalized
        source_is_normalized = True
        if all(char.value.isspace() for char in normalized.chars):
            if not allow_blank:
                return SympyParseFailure("No submitted answer.")
            if not blank_value.strip():
                return SymbolicSubmissionParseSuccess("", "")
            source = _plsympy.source.MappedText.from_raw_text(blank_value)
            source_is_normalized = False

        try:
            if source_is_normalized:
                parsed, _ = _plsympy.parser.evaluate_normalized(
                    source,
                    locals_for_eval,
                    allow_complex=allow_complex,
                    allow_sets=allow_sets,
                    simplify_expression=simplify_expression,
                    allow_extra_symbols=False,
                )
            else:
                parsed, _ = _plsympy.parser.evaluate_raw(
                    source.raw_text,
                    locals_for_eval=locals_for_eval,
                    allow_complex=allow_complex,
                    allow_sets=allow_sets,
                    simplify_expression=simplify_expression,
                )
        except Exception as exc:
            return _plsympy.errors.parse_failure_from_exception(
                source.raw_text, exc, allow_complex=allow_complex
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
    serialized_mathjson = formula_editor_mathjson if use_mathjson else None
    if formula_editor and serialized_mathjson is None:
        with suppress(TypeError):
            serialized_mathjson = _plsympy.mathjson.sympy_to_raw_mathjson(parsed)
    return SymbolicSubmissionParseSuccess(parsed, submission_json, serialized_mathjson)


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
    return _plsympy.names.get_builtin_constants(
        allow_complex=allow_complex, allow_hidden=allow_hidden
    )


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
    return get_builtin_functions(
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
        include_helpers=include_helpers,
        include_set_operators=False,
    )


def get_builtin_functions(
    *,
    allow_trig_functions: bool = True,
    allow_sets: bool = False,
    include_helpers: bool = True,
    include_set_operators: bool = True,
) -> set[str]:
    """Return the set of built-in function and operator names.

    Parameters:
        allow_trig_functions: Whether to include trigonometric functions.
        allow_sets: Whether to include set operators and constructors.
        include_helpers: Whether to include internal parsing helpers.
        include_set_operators: Whether to include set operator aliases.

    Returns:
        A set of built-in function and operator names.
    """
    return _plsympy.names.get_builtin_functions(
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
        include_helpers=include_helpers,
        include_set_operators=include_set_operators,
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
    result = _plsympy.names.validate_and_normalize_names(
        variables=variables,
        custom_functions=custom_functions,
        allow_complex=allow_complex,
        allow_hidden=allow_hidden_variables,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    if isinstance(result, _plsympy.names.NameValidationSuccess):
        return

    conflicts = result.variable_conflicts + result.custom_function_conflicts
    raise ValueError(
        f'Element "{element_name}" specifies names that conflict with built-ins: '
        f"{', '.join(conflicts)}. These are automatically available and should not be listed."
    )


def validate_set_names(
    variables: Iterable[str], custom_functions: Iterable[str]
) -> None:
    """Reject variable and function names reserved by set notation."""
    return _plsympy.set_expression.validate_names(variables, custom_functions)


def greek_unicode_transform(input_str: str) -> str:
    """Return input_str where all unicode greek letters are replaced by their spelled-out english names."""
    return _plsympy.names.greek_unicode_transform(input_str)


def sympy_to_raw_mathjson(expr: sympy.Basic) -> str:
    """Serialize a supported SymPy expression as JSON text containing MathJSON."""
    return _plsympy.mathjson.sympy_to_raw_mathjson(expr)
