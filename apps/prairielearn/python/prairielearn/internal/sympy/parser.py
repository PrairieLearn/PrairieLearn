"""Validated parsing and evaluation of symbolic expressions."""

import ast
import json
from collections import deque
from collections.abc import Iterable, Mapping, Sequence
from types import MappingProxyType as FrozenDict
from typing import Any, Final, Never, Protocol, cast, overload

import sympy

from . import constants, errors, names, source
from . import evaluation as sympy_evaluation
from . import expression as sympy_expression
from . import mathjson as internal_mathjson
from .source import MappedText
from .types import (
    AssumptionsDictT,
    ASTSympyType,
    ASTWhiteListT,
    LocalsForEval,
    SympyFunctionMapT,
    SympyMapT,
    SympyParseFailure,
    SympyParseResult,
    SympyParseSuccess,
)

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


_SET_OPERATION_FUNCTIONS: Final[FrozenDict[type[ast.operator], str]] = FrozenDict({
    ast.Add: "Union",
    ast.Sub: "Complement",
    ast.BitAnd: "Intersection",
    ast.BitOr: "Union",
})


def _builtin_function_arities(name: str) -> tuple[int, ...] | None:
    """Return the argument counts a built-in function accepts, or None if any count is allowed."""
    if name in constants.builtin_function_arity_overrides:
        return constants.builtin_function_arity_overrides[name]
    function = constants.functions.get(name) or constants.trig_functions.get(name)
    nargs = getattr(function, "nargs", None)
    if isinstance(nargs, sympy.FiniteSet):
        return tuple(sorted(int(cast(sympy.Integer, arity)) for arity in nargs))
    return None


class _ASTVisitor(Protocol):
    def visit(self, node: ast.AST) -> ASTSympyType | None: ...

    def generic_visit(self, node: ast.AST) -> None: ...

    def is_name_of_function(self, node: ast.AST) -> bool: ...

    def get_parent_with_location(self, node: ast.AST) -> Any: ...


class SympyASTChecker(ast.NodeVisitor):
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
        visitor: _ASTVisitor | None = None,
    ) -> None:
        self.whitelist = whitelist
        self.variables = variables
        self.functions = functions
        self.resolved_names = variables if resolved_names is None else resolved_names
        self.__parents = {}
        self.__set_operations = set()
        self.__type_cache = {}
        self.allow_sets = allow_sets
        # Keep recursive traversal on the caller's visitor so overrides apply.
        self._visitor = self if visitor is None else visitor

    def visit(self, node: ast.AST) -> ASTSympyType | None:
        if not isinstance(node, self.whitelist):
            err_node = self._visitor.get_parent_with_location(node)
            raise errors.HasInvalidExpressionError(err_node.col_offset)
        visitor = getattr(
            self._visitor,
            "visit_" + node.__class__.__name__,
            self._visitor.generic_visit,
        )
        return visitor(node)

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

    def check_expression(
        self, expr: str
    ) -> tuple[ast.Expression, frozenset[ast.BinOp | ast.Call]]:
        # Parse (convert string to AST)
        try:
            root = ast.parse(expr, mode="eval")
        except SyntaxError as exc:
            offset = exc.offset if exc.offset is not None else -1
            raise errors.HasParseError(offset) from exc

        # Link each node to its parent
        self.__parents = {
            id(child): node
            for node in ast.walk(root)
            for child in ast.iter_child_nodes(node)
        }
        try:
            self._visitor.visit(root)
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
        return self._visitor.visit(node)

    def visit_Expression(self, node: ast.Expression) -> ASTSympyType | None:
        return self._set_type(node, self._get_type(node.body))

    def visit_Constant(self, node: ast.Constant) -> ASTSympyType | None:
        if node.value is True or node.value is False:
            return self._set_type(node, ASTSympyType.BOOL)
        if node.kind is not None:
            return self._set_type(node, ASTSympyType.STRING)
        return self._set_type(node, ASTSympyType.SCALAR)

    def visit_Name(self, node: ast.Name) -> ASTSympyType | None:
        if not isinstance(node.ctx, ast.Load) or self._visitor.is_name_of_function(
            node
        ):
            return self._set_type(node, None)

        is_variable = node.id in self.variables
        if not is_variable and node.id in self.functions:
            err_node = self._visitor.get_parent_with_location(node)
            raise errors.FunctionNameWithoutArgumentsError(
                err_node.col_offset, err_node.id
            )

        if is_variable or node.id in self.resolved_names:
            value = self.resolved_names.get(node.id, self.variables.get(node.id))
            if self.allow_sets and isinstance(value, sympy.Set):
                return self._set_type(node, ASTSympyType.SET)
            if isinstance(value, (sympy.Expr, complex)):
                return self._set_type(node, ASTSympyType.SCALAR)

        return self._set_type(node, None)

    def visit_Call(self, node: ast.Call) -> ASTSympyType | None:
        if isinstance(node.func, ast.Name) and node.func.id not in self.functions:
            err_node = self._visitor.get_parent_with_location(node)
            raise errors.HasInvalidFunctionError(err_node.col_offset, err_node.func.id)

        self._visitor.generic_visit(node)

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
                and fn in constants.set_functions
                and resolved_function == constants.set_functions[fn]
            ):
                inferred_type = self._infer_set_function_type(name, args)
                if fn in _SET_OPERATION_FUNCTIONS.values():
                    self.__set_operations.add(node)
                return self._set_type(node, inferred_type)
            case fn if fn in constants.functions or fn in constants.trig_functions:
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
            err_node = self._visitor.get_parent_with_location(node)
            raise errors.HasInvalidExpressionError(err_node.col_offset)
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
            msg = errors.format_comma_separated(sorted(set(map(len, overloads))))
            raise errors.HasFunctionArityError(fn_name, len(args), msg)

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
        raise errors.HasArgumentTypeError(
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
                    raise errors.HasFunctionArityError(name, len(args), "1+")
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


def ast_check_str(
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
        resolved_names = constants.sympy_globals | local_names

    return SympyASTChecker(
        whitelist,
        locals_for_eval["variables"],
        locals_for_eval["helpers"] | locals_for_eval["functions"],
        allow_sets=allow_sets,
        resolved_names=resolved_names,
    ).check_expression(expr)


def sympy_check(
    expr: sympy.Basic,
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
                    raise errors.HasInvalidSymbolError(str_item)
                if isinstance(item, sympy.Float):
                    raise errors.HasFloatError(float(str(item)))
                if not allow_sets and isinstance(item, sympy.Set):
                    raise errors.HasSetNotationError
            if check_complex and not allow_complex and _is_disallowed_complex(item):
                raise errors.HasComplexError("complex values not allowed")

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
            raise errors.BaseSympyError from exc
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


@overload
def evaluate_raw(
    raw_input: str,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    variables: Sequence[str] = (),
    custom_functions: Sequence[str] = (),
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str]: ...
@overload
def evaluate_raw(
    raw_input: str,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    locals_for_eval: LocalsForEval | None = None,
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str]: ...
def evaluate_raw(
    raw_input: str,
    *,
    allow_hidden: bool = False,
    allow_complex: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    simplify_expression: bool = True,
    variables: Sequence[str] = (),
    custom_functions: Sequence[str] = (),
    locals_for_eval: LocalsForEval | None = None,
    assumptions: AssumptionsDictT | None = None,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str]:
    """Convert a raw source string to a SymPy expression and its code."""
    if locals_for_eval is None:
        locals_for_eval = names.build_locals_for_eval(
            variables,
            allow_hidden=allow_hidden,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_functions,
            assumptions=assumptions,
        )
    elif variables or custom_functions:
        raise ValueError("Pass either locals_for_eval= or variables/custom_functions=")

    normalized = source.normalize_source(
        raw_input,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        interpret_absolute_values=False,
        formula_editor=False,
    )
    return evaluate_normalized(
        normalized,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        resolved_name_overrides=resolved_name_overrides,
    )


def evaluate_normalized(
    normalized: MappedText,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool = False,
    allow_sets: bool = False,
    simplify_expression: bool = True,
    allow_extra_symbols: bool = False,
    resolved_name_overrides: Mapping[str, Any] | None = None,
    parser_start: sympy_expression.ParserStart = "symbolic_start",
    simplify_set_operations: bool | None = None,
    delimited_syntax: sympy_evaluation.DelimitedSyntax = "interval",
) -> tuple[sympy.Expr, str]:
    """Evaluate normalized mapped source with the shared expression grammar."""
    source = normalized
    context = _make_evaluation_context(
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        resolved_name_overrides=resolved_name_overrides,
        simplify_set_operations=simplify_set_operations,
        delimited_syntax=delimited_syntax,
    )
    try:
        result, structure = sympy_expression.parse_and_evaluate_with_structure(
            source, context, parser_start
        )
    except sympy_evaluation.ExpressionEvaluationError as exc:
        _raise_evaluation_error(exc)

    _check_evaluated_result(
        result,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
    )
    return cast(sympy.Expr, result), structure


def _make_evaluation_context(
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool,
    allow_sets: bool,
    simplify_expression: bool,
    allow_extra_symbols: bool,
    resolved_name_overrides: Mapping[str, Any] | None,
    simplify_set_operations: bool | None,
    delimited_syntax: sympy_evaluation.DelimitedSyntax,
) -> sympy_evaluation.EvaluationContext:
    legacy_untyped_names = frozenset(resolved_name_overrides or ())
    legacy_untyped_functions = frozenset(
        name
        for name in constants.legacy_custom_function_overrides
        if name in locals_for_eval["functions"]
        and locals_for_eval["functions"][name] != constants.set_functions[name]
    )
    return sympy_evaluation.EvaluationContext.from_locals_for_eval(
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        simplify_set_operations=simplify_set_operations,
        delimited_syntax=delimited_syntax,
        legacy_untyped_names=legacy_untyped_names,
        legacy_untyped_functions=legacy_untyped_functions,
    )


def _check_evaluated_result(
    result: sympy_evaluation.SympyValue,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool,
    allow_sets: bool,
    simplify_expression: bool,
    allow_extra_symbols: bool,
) -> None:
    sympy_check(
        cast(sympy.Basic, result),
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        allow_extra_symbols=allow_extra_symbols,
        check_evaluated_complex=not simplify_expression and not allow_complex,
    )


def _evaluate_mathjson_source(
    value: internal_mathjson.MathJsonExpression,
    source: MappedText,
    locals_for_eval: LocalsForEval,
    *,
    allow_complex: bool,
    allow_sets: bool,
    simplify_expression: bool,
    allow_extra_symbols: bool,
    resolved_name_overrides: Mapping[str, Any] | None = None,
    simplify_set_operations: bool | None = None,
    delimited_syntax: sympy_evaluation.DelimitedSyntax = "interval",
) -> tuple[sympy.Expr, str]:
    context = _make_evaluation_context(
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
        resolved_name_overrides=resolved_name_overrides,
        simplify_set_operations=simplify_set_operations,
        delimited_syntax=delimited_syntax,
    )
    try:
        result, structure = sympy_expression.evaluate_mathjson_with_structure(
            value, source, context
        )
    except sympy_evaluation.ExpressionEvaluationError as exc:
        _raise_evaluation_error(exc)
    _check_evaluated_result(
        result,
        locals_for_eval,
        allow_complex=allow_complex,
        allow_sets=allow_sets,
        simplify_expression=simplify_expression,
        allow_extra_symbols=allow_extra_symbols,
    )
    return cast(sympy.Expr, result), structure


def _raise_evaluation_error(
    error: sympy_evaluation.ExpressionEvaluationError,
) -> Never:
    diagnostic = error.diagnostic
    if isinstance(diagnostic, sympy_evaluation.ParseDiagnostic):
        public_error: errors.BaseSympyError = errors.HasParseError(diagnostic.offset)
    elif isinstance(diagnostic, sympy_evaluation.InvalidExpressionDiagnostic):
        public_error = errors.HasInvalidExpressionError(diagnostic.offset)
    elif isinstance(diagnostic, sympy_evaluation.InvalidFunctionDiagnostic):
        public_error = errors.HasInvalidFunctionError(
            diagnostic.offset, diagnostic.text
        )
    elif isinstance(diagnostic, sympy_evaluation.FunctionWithoutArgumentsDiagnostic):
        public_error = errors.FunctionNameWithoutArgumentsError(
            diagnostic.offset, diagnostic.text
        )
    elif isinstance(diagnostic, sympy_evaluation.InvalidSymbolDiagnostic):
        public_error = errors.HasInvalidSymbolError(
            diagnostic.symbol, diagnostic.offset
        )
    elif isinstance(diagnostic, sympy_evaluation.FloatDiagnostic):
        public_error = errors.HasFloatError(diagnostic.value)
    elif isinstance(diagnostic, sympy_evaluation.SetNotationDiagnostic):
        public_error = errors.HasSetNotationError()
    elif isinstance(diagnostic, sympy_evaluation.SetExpressionDiagnostic):
        public_error = errors._HasSetExpressionError(diagnostic.message)
    elif isinstance(diagnostic, sympy_evaluation.ArgumentTypeDiagnostic):
        public_error = errors.HasArgumentTypeError(
            diagnostic.function,
            ASTSympyType(diagnostic.got.value),
            tuple(ASTSympyType(value.value) for value in diagnostic.allowable_types),
            diagnostic.argument_index,
            diagnostic.offset,
        )
        if public_error.offset == -1 and error.span is not None:
            public_error.offset = error.span.start
    elif isinstance(diagnostic, sympy_evaluation.FunctionArityDiagnostic):
        public_error = errors.HasFunctionArityError(
            diagnostic.function,
            diagnostic.provided,
            diagnostic.expected,
            diagnostic.offset,
        )
        if public_error.offset == -1 and error.span is not None:
            public_error.offset = error.span.start
    else:
        public_error = errors.BaseSympyError()

    if error.cause is not None:
        raise public_error from error.cause
    raise public_error from None


def try_parse_mathjson_as_sympy(
    raw_mathjson: str,
    source_text: str,
    variables: Iterable[str] | None,
    *,
    allow_complex: bool = False,
    allow_hidden: bool = False,
    allow_sets: bool = False,
    allow_trig_functions: bool = True,
    custom_functions: Sequence[str] = (),
    simplify_expression: bool = True,
    assumptions: AssumptionsDictT | None = None,
    additional_variables: Mapping[str, sympy.Basic | complex] | None = None,
    simplify_set_operations: bool | None = None,
    allow_set_functions: bool = True,
    delimited_syntax: sympy_evaluation.DelimitedSyntax = "interval",
) -> SympyParseResult:
    """Validate and evaluate raw MathJSON without invoking the text parser."""
    try:
        value = json.loads(raw_mathjson)
    except (json.JSONDecodeError, TypeError):
        return SympyParseFailure(errors.SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
    if value is None:
        return SympyParseFailure(errors.SYMPY_PARSE_ERROR_WITHOUT_LOCATION)

    try:
        locals_for_eval = names.build_locals_for_eval(
            variables,
            allow_hidden=allow_hidden,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            allow_trig_functions=allow_trig_functions,
            custom_functions=custom_functions,
            assumptions=assumptions,
            additional_variables=additional_variables,
            allow_set_functions=allow_set_functions,
        )
        parsed, _ = _evaluate_mathjson_source(
            cast(internal_mathjson.MathJsonExpression, value),
            MappedText.from_raw_text(source_text),
            locals_for_eval,
            allow_complex=allow_complex,
            allow_sets=allow_sets,
            simplify_expression=simplify_expression,
            allow_extra_symbols=False,
            simplify_set_operations=simplify_set_operations,
            delimited_syntax=delimited_syntax,
        )
    except Exception as exc:
        return errors.parse_failure_from_exception(
            source_text, exc, allow_complex=allow_complex
        )
    return SympyParseSuccess(parsed)
