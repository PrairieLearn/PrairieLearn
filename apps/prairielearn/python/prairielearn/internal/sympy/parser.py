"""Validated parsing and evaluation of symbolic expressions."""

import ast
import re
from collections import deque
from collections.abc import Iterable, Mapping, Sequence
from functools import wraps
from io import StringIO
from tokenize import NAME, NUMBER, OP, TokenError, generate_tokens
from types import CodeType
from types import MappingProxyType as FrozenDict
from typing import Any, Final, Protocol, cast, overload

import sympy
from sympy.parsing import sympy_parser
from sympy.parsing.sympy_parser import DICT, TOKEN, TRANS

from . import constants, errors, names, source
from .source import MappedText
from .types import (
    AssumptionsDictT,
    ASTSympyType,
    ASTWhiteListT,
    LocalsForEval,
    SympyFunctionMapT,
    SympyMapT,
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
        raise errors.HasInvalidSymbolError(invalid_symbol)
    if float_value is not None:
        raise errors.HasFloatError(float_value)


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
                self.evaluation_locals[protected_name] = constants.set_functions[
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
) -> tuple[sympy.Expr, str | CodeType]: ...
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
) -> tuple[sympy.Expr, str | CodeType]: ...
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
) -> tuple[sympy.Expr, str | CodeType]:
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
    allow_complex: bool,
    allow_sets: bool,
    simplify_expression: bool,
    allow_extra_symbols: bool,
    resolved_name_overrides: Mapping[str, Any] | None = None,
) -> tuple[sympy.Expr, str | CodeType]:
    """Evaluate output from source.normalize_source, checking the AST and result.

    Source normalization checks tokens and interprets notation. This function
    checks AST safety, function signatures, symbols, floats, and complex/set
    values before returning the expression and its evaluation code.

    Raises:
        BaseSympyError: If evaluation fails or the resulting expression is invalid.
        FunctionNameWithoutArgumentsError: If a function name has no arguments.
        HasArgumentTypeError: If a function or operator receives incompatible types.
        HasFunctionArityError: If a function receives the wrong number of arguments.
        HasInvalidExpressionError: If the AST contains unsupported operations.
        HasInvalidFunctionError: If a call refers to an unavailable function.
        HasInvalidSymbolError: If an unconfigured symbol appears in the expression.
        HasParseError: If the generated code or evaluated operands are invalid.
    """
    expression_text = normalized.text()

    local_dict: DICT = {
        k: v
        for inner_dict in locals_for_eval.values()
        for k, v in cast(SympyMapT, inner_dict).items()
    }

    # Keep mutations made during one parse from affecting later parses.
    global_dict = dict(constants.sympy_globals)

    transformations = (
        *sympy_parser.standard_transformations,
        sympy_parser.implicit_multiplication_application,
    )
    if allow_sets:
        transformations = (
            _unmangle_infix_binops_transformation(constants.set_operators.keys()),
            _set_literal_transformation,
            _set_operation_transformation,
            _interval_transformation,
            *transformations,
        )
    else:
        # check for open intervals
        transformations = (
            _err_on_transform(_interval_transformation, errors.HasSetNotationError),
            *transformations,
        )

    try:
        code = sympy_parser.stringify_expr(
            expression_text, local_dict, global_dict, transformations
        )
    except (TokenError, IndexError) as exc:
        # SymPy can raise errors.IndexError on malformed token streams for some invalid
        # inputs instead of a cleaner TokenError. Treat those the same way so the
        # caller receives a normal syntax error rather than an unexpected error.
        raise errors.HasParseError(-1) from exc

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
        expression_ast, set_operations = ast_check_str(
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
    # TODO: offload error wrangling logic to the errors module
    except (errors.HasArgumentTypeError, errors.HasFunctionArityError) as exc:
        exc.offset = _resolve_error_offset(normalized, exc.fn)
        raise
    except (
        errors.HasInvalidFunctionError,
        errors.FunctionNameWithoutArgumentsError,
    ) as exc:
        exc.offset = _resolve_error_offset(normalized, exc.text)
        raise
    except errors.HasInvalidSymbolError as exc:
        exc.offset = _resolve_invalid_symbol_offset(normalized, exc.symbol)
        raise
    except errors.HasInvalidExpressionError as exc:
        exc.offset = _resolve_ast_error_offset(normalized, code, exc.offset)
        raise
    except errors.HasParseError as exc:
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
        offset = _resolve_evaluation_type_error_offset(normalized, exc)
        if offset is not None:
            raise errors.HasParseError(offset) from exc
        raise errors.BaseSympyError from exc
    except Exception as exc:
        raise errors.BaseSympyError from exc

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
    except errors.HasInvalidSymbolError as exc:
        exc.offset = _resolve_invalid_symbol_offset(normalized, exc.symbol)
        raise

    return res, evaluation_code


_EVALUATION_TYPE_ERROR_PATTERN = re.compile(
    r"(unsupported operand type\(s\)|wrong number of arguments) for (?P<operator>[^:]+):"
)


def _resolve_evaluation_type_error_offset(
    source: MappedText, exc: TypeError
) -> int | None:
    match = _EVALUATION_TYPE_ERROR_PATTERN.search(str(exc))
    if match is None:
        return None

    # for some TypeErrors, both the op and magic-method are provided, e.g `...for ** or pow():...`
    # see https://chromium.googlesource.com/external/github.com/python/cpython/+/refs/tags/v3.7.17/Objects/abstract.c
    # line 925 for an example.
    names = match.group("operator").replace("()", "").split(" or ")
    raw_offsets = _find_error_offsets(source, set(names))
    if not raw_offsets:
        return None
    return raw_offsets.pop() if len(raw_offsets) == 1 else -1


def _resolve_error_offset(source: MappedText, *names: str) -> int:
    raw_offsets = _find_error_offsets(source, set(names))
    return raw_offsets.pop() if len(raw_offsets) == 1 else -1


def _find_error_offsets(source: MappedText, candidates: set[str]) -> set[int]:
    aliases = tuple(
        alias
        for alias, transformed_operator in constants.set_operator_desugars.items()
        if transformed_operator in candidates
    )
    candidates.update(aliases)
    raw_offsets: set[int] = set()
    try:
        for token_offset, token in source.tokenize():
            if token.string in candidates or (
                token.type == NAME
                and names.split_mangled_binop(aliases, token.string) is not None
            ):
                raw_offsets.add(source.chars[token_offset].raw_offset)
    except TokenError:
        return set()
    return raw_offsets


def _resolve_invalid_symbol_offset(source: MappedText, symbol: str) -> int | None:
    raw_offsets = _find_error_offsets(source, {symbol})
    if raw_offsets:
        return max(raw_offsets)
    offset = errors.find_symbol_offset(source.text(), symbol)
    return source.chars[offset].raw_offset if offset != -1 else None


def _resolve_ast_error_offset(source: MappedText, code: str, offset: int) -> int:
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
            return source.chars[source_offset].raw_offset
    return -1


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


def _err_on_transform(trans: TRANS, exc: type[errors.BaseSympyError]) -> TRANS:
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
    set_fn_names = constants.set_functions.keys() | set_notation_only_tokens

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
                split = names.split_mangled_binop(bin_lit_set, text)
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
    set_ops = constants.set_operator_desugars
    return [
        (OP, set_ops[text]) if text in set_ops else (typ, text) for typ, text in tokens
    ]
