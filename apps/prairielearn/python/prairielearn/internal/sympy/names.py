"""Symbolic names and evaluation namespaces."""

import string
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from types import MappingProxyType as FrozenDict

import sympy

from . import constants as const
from .errors import (
    HasConflictingFunctionError,
    HasConflictingVariableError,
    HasInvalidAssumptionError,
)
from .types import AssumptionsDictT, LocalsForEval


def _allows_legacy_custom_function_override(name: str) -> bool:
    return name in const.legacy_custom_function_overrides


def build_locals_for_eval(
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
        locals_for_eval["functions"][name] = sympy.Function(name)

    return locals_for_eval


def _split_mangled_binop(binops: Sequence[str], text: str) -> tuple[str, str] | None:
    r"""Returns (op, num_text) if text is <op>\d+"""
    if text not in binops:
        stripped = text.rstrip(string.digits)
        if stripped in binops:
            return stripped, text[len(stripped) :]
    return None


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
