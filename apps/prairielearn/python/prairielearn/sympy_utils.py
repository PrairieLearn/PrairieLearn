"""Utility functions for parsing and evaluating SymPy expressions.

```python
from prairielearn.sympy_utils import ...
```
"""

# Exceptions documented here are raised by the internal implementations.
# ruff:file-ignore[docstring-extraneous-exception]

from collections.abc import Iterable, Sequence
from types import CodeType
from typing import Any, TypeGuard

import sympy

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
from prairielearn.internal.sympy.parser import CheckAST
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

STANDARD_OPERATORS = _plsympy.constants.standard_operators
SET_NOTATION_OPERATORS = _plsympy.constants.set_notation_operators
# Compatibility alias for code that previously accessed the container class.
_Constants = _plsympy.constants


def ast_check_str(
    expr: str, locals_for_eval: LocalsForEval, *, allow_sets: bool = False
) -> None:
    """Check the AST of the expression for security, whitelisting only certain nodes.

    This prevents the user from executing arbitrary code through `eval_expr`.
    """
    _plsympy.parser.check_ast(expr, locals_for_eval, allow_sets=allow_sets)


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
    sp_expr, _ = convert_string_to_sympy_with_source(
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
    return sp_expr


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
    return _plsympy.parser.convert_text_to_sympy_with_source(
        _plsympy.source.MappedText.from_raw_text(expr),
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
    result, _ = evaluate_with_source(
        expr, locals_for_eval, allow_complex=allow_complex, allow_sets=allow_sets
    )
    return result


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
    return _plsympy.parser.evaluate(
        _plsympy.source.MappedText.from_raw_text(expr),
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
    )


def find_symbol_offset(expr: str, symbol: str) -> int:
    """Return an approximate offset for symbol in expr for caret rendering."""
    return _plsympy.errors.find_symbol_offset(expr, symbol)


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
    return _plsympy.names.get_builtin_callable_functions(
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
        include_helpers=include_helpers,
    )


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
    return _plsympy.names.get_builtin_functions(
        allow_trig_functions=allow_trig_functions, allow_sets=allow_sets
    )


def get_items_list(items_string: str | None) -> list[str]:
    """Return a list of items from a comma-separated string."""
    return _plsympy.source.get_items_list(items_string)


def greek_unicode_transform(input_str: str) -> str:
    """Return input_str where all unicode greek letters are replaced by their spelled-out english names."""
    return _plsympy.names.greek_unicode_transform(input_str)


def is_sympy_json(json: Any) -> TypeGuard[SympyJson]:
    """Check if the input is a valid SymPy JSON dict.

    Returns:
        `True` if the input is a valid SymPy JSON dict, `False` otherwise.
    """
    return _plsympy.serialization.is_sympy_json(json)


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
    return _plsympy.serialization.json_to_sympy(
        sympy_expr_dict,
        allow_sets=allow_sets,
        allow_complex=allow_complex,
        allow_trig_functions=allow_trig_functions,
        simplify_expression=simplify_expression,
    )


def point_to_error(expr: str, ind: int, w: int = 5) -> str:
    """Generate a string with a pointer to error in expr with index ind.

    If ind is -1, returns the full expression without a caret pointer.

    Returns:
        A string with the error location in the expression.
    """
    return _plsympy.errors.point_to_error(expr, ind, w)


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
    return _plsympy.serialization.sympy_to_json(
        a,
        allow_complex=allow_complex,
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    )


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
    return _plsympy.parser.try_parse_text_as_sympy(
        _plsympy.source.MappedText.from_raw_text(expr),
        variables,
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        custom_functions=custom_functions,
        simplify_expression=simplify_expression,
        assumptions=assumptions,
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
    imaginary_unit: str | None = None,
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
) -> SymbolicSubmissionParseResult:
    """Normalize, parse, and serialize a symbolic element submission.

    A blank value of None rejects blank input; a string supplies its value,
    with an empty string preserving an empty answer.

    Returns:
        A parsed submission, an empty answer, or a formatted parse failure.
    """
    return _plsympy.submission.try_parse_symbolic_submission(
        submission,
        variables,
        formula_editor=formula_editor,
        formula_editor_latex=formula_editor_latex,
        blank_value=blank_value,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
        custom_functions=custom_functions,
        imaginary_unit=imaginary_unit,
        simplify_expression=simplify_expression,
        assumptions=assumptions,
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
    return _plsympy.names.validate_names_for_conflicts(
        element_name,
        variables,
        custom_functions,
        allow_complex=allow_complex,
        allow_hidden_variables=allow_hidden_variables,
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    )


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
        allow_sets=allow_sets,
        allow_hidden=allow_hidden,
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
