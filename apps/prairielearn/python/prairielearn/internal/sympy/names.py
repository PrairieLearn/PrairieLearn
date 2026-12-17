"""Symbolic names and evaluation namespaces."""

import string
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType as FrozenDict
from typing import Any

import sympy

from . import constants as const
from .errors import (
    HasConflictingFunctionError,
    HasConflictingVariableError,
    HasInvalidAssumptionError,
)
from .types import AssumptionsDictT, LocalsForEval


def allows_legacy_custom_function_override(name: str) -> bool:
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
    additional_variables: Mapping[str, sympy.Basic | complex] | None = None,
    additional_functions: Mapping[str, Callable[..., Any]] | None = None,
    allow_set_functions: bool = True,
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
    name_validation = validate_and_normalize_names(
        variables=variables if variables is not None else (),
        custom_functions=custom_functions if custom_functions is not None else (),
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
        allow_sets=allow_sets,
        allow_trig_functions=allow_trig_functions,
    )

    if isinstance(name_validation, NameValidationFailure):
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

    if allow_sets and allow_set_functions:
        locals_for_eval["functions"].update(const.set_functions)
    if allow_sets:
        locals_for_eval["variables"].update(const.mathlive_named_sets)

    if additional_variables is not None:
        locals_for_eval["variables"].update(additional_variables)
    if additional_functions is not None:
        locals_for_eval["functions"].update(additional_functions)

    for name, raw_name in name_validation.normalized_variables.items():
        var_assumptions = (assumptions and assumptions.get(raw_name)) or {}
        locals_for_eval["variables"][name] = sympy.Symbol(name, **var_assumptions)

    for name in name_validation.normalized_custom_functions:
        locals_for_eval["functions"][name] = sympy.Function(name)

    return locals_for_eval


def split_mangled_binop(binops: Sequence[str], text: str) -> tuple[str, str] | None:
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


def get_builtin_functions(
    *,
    allow_trig_functions: bool = True,
    allow_sets: bool = False,
    include_helpers: bool = True,
    include_set_operators: bool = True,
) -> set[str]:
    """Return built-in function names and optional set operator aliases.

    Parameters:
        allow_trig_functions: Whether to include trigonometric functions.
        allow_sets: Whether to include set constructors and operators.
        include_helpers: Whether to include internal parsing helpers.
        include_set_operators: Whether to include set operator aliases when sets are allowed.

    Returns:
        A set of built-in function and operator names.
    """
    names = set(const.functions)
    if include_helpers:
        names.update(const.helpers)
    if allow_trig_functions:
        names.update(const.trig_functions)
    if allow_sets:
        names.update(const.set_functions)
        if include_set_operators:
            names.update(const.set_operators)
    return names


@dataclass(frozen=True, slots=True)
class NameValidationSuccess:
    normalized_variables: FrozenDict[str, str]
    normalized_custom_functions: FrozenDict[str, str]


@dataclass(frozen=True, slots=True)
class NameValidationFailure:
    variable_conflicts: tuple[str, ...]
    custom_function_conflicts: tuple[str, ...]


type NameValidationResult = NameValidationSuccess | NameValidationFailure


def validate_and_normalize_names(
    *,
    variables: Iterable[str],
    custom_functions: Iterable[str],
    allow_complex: bool,
    allow_hidden: bool,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> NameValidationResult:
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
        include_set_operators=True,
    ) | get_builtin_constants(
        allow_complex=allow_complex,
        allow_hidden=allow_hidden,
    )
    if allow_sets:
        builtins.update(const.mathlive_named_sets)
    set_ops = tuple(const.set_operators.keys())

    def _conflicts(name: str) -> bool:
        if name in builtins:
            return True
        return allow_sets and split_mangled_binop(set_ops, name) is not None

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
                and not allows_legacy_custom_function_override(sanitized)
            )
        ):
            conflict_fns.append(raw)
        else:
            valid_fns[sanitized] = raw

    if conflict_vars or conflict_fns:
        return NameValidationFailure(
            variable_conflicts=tuple(conflict_vars),
            custom_function_conflicts=tuple(conflict_fns),
        )

    return NameValidationSuccess(
        normalized_variables=FrozenDict(valid_vars),
        normalized_custom_functions=FrozenDict(valid_fns),
    )


def greek_unicode_transform(input_str: str) -> str:
    """Return input_str where all unicode greek letters are replaced by their spelled-out english names."""
    return input_str.translate(const.greek_alphabet)
