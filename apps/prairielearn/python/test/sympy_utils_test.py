import ast
import json
import re
from collections.abc import Callable
from itertools import chain, repeat
from typing import Any

import prairielearn as pl
import prairielearn.sympy_utils as psu
import pytest
import sympy
from prairielearn.internal.sympy import constants as sympy_constants
from prairielearn.internal.sympy import mathjson as internal_mathjson
from prairielearn.internal.sympy import parser


def test_constants_compatibility_alias() -> None:
    assert psu._Constants is sympy_constants
    assert psu.STANDARD_OPERATORS is sympy_constants.standard_operators
    assert psu.SET_NOTATION_OPERATORS is sympy_constants.set_notation_operators


def _caret_template(template_expr: str) -> tuple[str, str]:
    """Build a caret assertion from a single-string template.

    The template should contain exactly one ``!`` placeholder marking the
    caret position, such as ``"1 + !bad_name"`` or ``"1 !** {2}"``. The returned tuple
    is ``(expr, caret_output)`` where ``expr`` is the template with the placeholder
    removed and ``caret_output`` is `psu.point_to_error(expr, expr.index(!))`

    Raises:
        UsageError: if the template does not contain exactly one marker symbol

    Returns:
        A tuple that consists of (sympy_expr_text, _caret(text, ))
    """
    # NOTE: the marker was originally ^ itself, but it's used by our syntax...
    match template_expr.split("!", maxsplit=2):
        case [left, right]:
            base = left + right
            return base, psu.point_to_error(base, len(left))
        case _:
            raise pytest.UsageError("caret template must have exactly one unescaped !")


@pytest.mark.parametrize(
    ("text", "offset", "expected"),
    [("x\r\n  y\r\n z", 9, " z\n ^ "), ("x\n  y\n\tz", 7, "\tz\n\t^ ")],
)
def test_point_to_error_keeps_caret_on_error_line(
    text: str, offset: int, expected: str
) -> None:
    assert psu.point_to_error(text, offset) == expected


def test_check_ast_preserves_visitor_overrides_and_attributes() -> None:
    values: list[Any] = []

    class RecordingChecker(psu.CheckAST):
        def visit_Constant(self, node: ast.Constant) -> psu.ASTSympyType | None:  # ruff:ignore[invalid-function-name]
            values.append(node.value)
            return super().visit_Constant(node)

    variables: psu.SympyMapT = {}
    functions: psu.SympyFunctionMapT = {}
    checker = RecordingChecker((ast.Expression, ast.Constant), variables, functions)

    assert checker.check_expression("1") is None
    assert values == [1]
    assert checker.variables is variables
    assert checker.functions is functions


def test_check_ast_delegates_recursive_traversal_and_helpers() -> None:
    visited: list[type[ast.AST]] = []
    generic_visited: list[type[ast.AST]] = []
    names: list[str] = []
    error_nodes: list[ast.AST] = []

    class RecordingChecker(psu.CheckAST):
        def visit(self, node: ast.AST) -> psu.ASTSympyType | None:
            visited.append(type(node))
            return super().visit(node)

        def generic_visit(self, node: ast.AST) -> None:
            generic_visited.append(type(node))
            super().generic_visit(node)

        def is_name_of_function(self, node: ast.AST) -> bool:
            assert isinstance(node, ast.Name)
            names.append(node.id)
            return super().is_name_of_function(node)

        def get_parent_with_location(self, node: ast.AST) -> Any:
            error_nodes.append(node)
            return super().get_parent_with_location(node)

    checker = RecordingChecker(
        (ast.Expression, ast.Call, ast.Name, ast.Load),
        {"x": sympy.Symbol("x")},
        {"f": sympy.Function("f")},
    )

    checker.check_expression("f(x)")

    assert visited == [ast.Expression, ast.Call, ast.Name, ast.Name]
    assert generic_visited == [ast.Call]
    assert names == ["f", "x"]

    with pytest.raises(psu.HasInvalidExpressionError):
        checker.check_expression("x.real")
    assert len(error_nodes) == 1
    assert isinstance(error_nodes[0], ast.Attribute)


def test_check_ast_configuration_remains_mutable() -> None:
    checker = psu.CheckAST((ast.Expression,), {}, {})
    whitelist = (ast.Expression, ast.BinOp, ast.Sub, ast.Name, ast.Load, ast.Call)
    variables: psu.SympyMapT = {"A": sympy.Symbol("A"), "B": sympy.Symbol("B")}
    functions: psu.SympyFunctionMapT = {"f": sympy.Function("f")}
    resolved_names = {"A": sympy.FiniteSet(1), "B": sympy.FiniteSet(2)}

    checker.whitelist = whitelist
    checker.variables = variables
    checker.functions = functions
    checker.resolved_names = resolved_names
    checker.allow_sets = True

    assert checker.whitelist is whitelist
    assert checker.variables is variables
    assert checker.functions is functions
    assert checker.resolved_names is resolved_names
    assert checker.allow_sets is True
    assert checker.check_expression("f(A - B)") is None

    checker.whitelist = (ast.Expression,)
    with pytest.raises(psu.HasInvalidExpressionError):
        checker.check_expression("A")


def test_check_ast_does_not_expose_internal_checker_methods() -> None:
    checker = psu.CheckAST((ast.Expression, ast.Constant), {}, {})

    assert not isinstance(checker, parser.SympyASTChecker)
    assert not hasattr(checker, "_check_expression")
    assert not hasattr(checker, "_enforce_signature")
    assert checker.check_expression("1") is None


def test_evaluate() -> None:
    """Test evaluate in the case of custom functions"""
    z = sympy.Symbol("z")
    f = sympy.Function("f")
    custom_function = sympy.Function("custom_function")

    locals_for_eval: psu.LocalsForEval = {
        "functions": {str(f): f, str(custom_function): custom_function},
        "variables": {str(z): z},
        "helpers": {},
    }

    expression = f(z) + custom_function(z, 1) + 3

    # Check that using custom functions on the backend works
    assert expression == psu.evaluate(
        "f(z) + custom_function(z, 1) + 3", locals_for_eval=locals_for_eval
    )

    # Safety check
    with pytest.raises(psu.BaseSympyError):
        psu.evaluate("eval('dict')", locals_for_eval=locals_for_eval)


def test_evaluate_does_not_mutate_locals() -> None:
    z = sympy.Symbol("z")
    f = sympy.Function("f")
    locals_for_eval: psu.LocalsForEval = {
        "functions": {"f": f},
        "variables": {"z": z},
        "helpers": {},
    }

    assert psu.evaluate("f(z)", locals_for_eval=locals_for_eval) == f(z)
    assert locals_for_eval == {
        "functions": {"f": f},
        "variables": {"z": z},
        "helpers": {},
    }


@pytest.mark.parametrize(
    "error_message",
    [
        "unexpected internal failure",
        "unsupported operand type(s) for /: 'Symbol' and 'Integer'",
    ],
)
def test_evaluate_preserves_unrecognized_type_error_as_internal(
    error_message: str,
) -> None:
    def raise_type_error(*_args: Any, **_kwargs: Any) -> None:
        raise TypeError(error_message)

    with pytest.raises(psu.BaseSympyError) as exc_info:
        psu.evaluate(
            "f(x)",
            locals_for_eval={
                "functions": {"f": raise_type_error},
                "variables": {"x": sympy.Symbol("x")},
                "helpers": {},
            },
        )
    assert type(exc_info.value) is psu.BaseSympyError
    assert isinstance(exc_info.value.__cause__, TypeError)


@pytest.mark.parametrize(
    ("expression", "expected", "expected_structure"),
    [
        (
            "f 2xy",
            sympy.Function("f")(2 * sympy.Symbol("x") * sympy.Symbol("y")),
            "f((2*(x*y)))",
        ),
        ("sin cos x", sympy.sin(sympy.cos(sympy.Symbol("x"))), "sin(cos(x))"),
        ("sin^2 2x", sympy.sin(2 * sympy.Symbol("x")) ** 2, "(sin((2*x))**2)"),
        (
            "sin 2x * y",
            sympy.sin(2 * sympy.Symbol("x")) * sympy.Symbol("y"),
            "(sin((2*x))*y)",
        ),
        (
            "sin 2 / x",
            sympy.sin(2) / sympy.Symbol("x"),
            "(sin(2)/x)",
        ),
        (
            "sin 2 % x",
            sympy.Mod(sympy.sin(2), sympy.Symbol("x")),
            "(sin(2)%x)",
        ),
        (
            "sin^3 x",
            sympy.sin(sympy.Symbol("x")) ** 3,
            "(sin(x)**3)",
        ),
    ],
)
def test_unparenthesized_call_consumes_implicit_token_stream(
    expression: str, expected: sympy.Expr, expected_structure: str
) -> None:
    result, structure = psu.convert_string_to_sympy_with_source(
        expression,
        ["x", "y"],
        custom_functions=["f"],
    )
    assert result == expected
    assert structure == expected_structure


@pytest.mark.parametrize("function", ["sin", "cos", "tan", "csc", "sec", "cot"])
@pytest.mark.parametrize("formula_editor", [False, True])
def test_positive_trig_function_power(function: str, *, formula_editor: bool) -> None:
    name = " ".join(function) if formula_editor else function
    result = psu.try_parse_symbolic_submission(
        f"{name} ^(2)(x)", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == getattr(sympy, function)(sympy.Symbol("x")) ** 2


@pytest.mark.parametrize(
    ("function", "inverse"),
    [
        ("sin", sympy.asin),
        ("cos", sympy.acos),
        ("tan", sympy.atan),
        ("csc", sympy.acsc),
        ("sec", sympy.asec),
        ("cot", sympy.acot),
    ],
)
@pytest.mark.parametrize("formula_editor", [False, True])
def test_inverse_trig_function_power(
    function: str, inverse: Callable[[sympy.Expr], sympy.Expr], *, formula_editor: bool
) -> None:
    name = " ".join(function) if formula_editor else function
    result = psu.try_parse_symbolic_submission(
        f"{name} ^-1(x)", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == inverse(sympy.Symbol("x"))


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("sin^2(cos^2(x))", sympy.sin(sympy.cos(sympy.Symbol("x")) ** 2) ** 2),
        ("sin^2(x)!", sympy.factorial(sympy.sin(sympy.Symbol("x")) ** 2)),
        ("sin^2 x!", sympy.sin(sympy.factorial(sympy.Symbol("x"))) ** 2),
        ("sin^2(x)2", 2 * sympy.sin(sympy.Symbol("x")) ** 2),
        ("sin^2(x)^-1", sympy.sin(sympy.Symbol("x")) ** -2),
        ("sin^2 x * y", sympy.sin(sympy.Symbol("x")) ** 2 * sympy.Symbol("y")),
        ("sin(x)^-1", 1 / sympy.sin(sympy.Symbol("x"))),
        ("(log(x))^2", sympy.log(sympy.Symbol("x")) ** 2),
        ("sin^2(x)!^2", sympy.factorial(sympy.sin(sympy.Symbol("x")) ** 2) ** 2),
        ("sin^-1(x)!", sympy.factorial(sympy.asin(sympy.Symbol("x")))),
        ("sin^-1(x)^2", sympy.asin(sympy.Symbol("x")) ** 2),
    ],
)
def test_function_power_scope(submission: str, expected: sympy.Expr) -> None:
    result = psu.try_parse_symbolic_submission(submission, ["x", "y"])

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        (
            "s i n ^2(c o s ^2(x))",
            sympy.sin(sympy.cos(sympy.Symbol("x")) ** 2) ** 2,
        ),
        (
            "s i n ^2(x)! * y",
            sympy.factorial(sympy.sin(sympy.Symbol("x")) ** 2) * sympy.Symbol("y"),
        ),
        (
            "l n x s i n ^2(x)",
            sympy.log(sympy.Symbol("x") * sympy.sin(sympy.Symbol("x")) ** 2),
        ),
    ],
)
def test_formula_editor_powered_function_scope(
    submission: str, expected: sympy.Expr
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x", "y"], formula_editor=True
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


def test_mathjson_parenthesized_powered_call_factorial_scope() -> None:
    result = psu.try_parse_symbolic_submission(
        "s i n ^2(x)!",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(["Factorial", ["Power", ["Sin", "x"], 2]]),
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.factorial(sympy.sin(sympy.Symbol("x")) ** 2)


@pytest.mark.parametrize(
    ("submission", "message"),
    [
        ("sin^-2(x)", "must be a positive integer literal"),
        ("sin^0(x)", "must be a positive integer literal"),
        ("sin^(1/2)(x)", "must be a positive integer literal"),
        ("sin^2.0(x)", "must be a positive integer literal"),
        ("sin^x(x)", "must be a positive integer literal"),
        ("sin^2^x", "must be a positive integer literal"),
        ("sin^2j", "must be a positive integer literal"),
        ("sin^2e+1", "must be a positive integer literal"),
        ("log^2(x)", "Only sin, cos, tan, csc, sec, and cot"),
        ("ln^2(x)", "Only sin, cos, tan, csc, sec, and cot"),
        ("asin^2(x)", "Only sin, cos, tan, csc, sec, and cot"),
        ("sinh^2(x)", "Only sin, cos, tan, csc, sec, and cot"),
        ("f^2(x)", "Only sin, cos, tan, csc, sec, and cot"),
    ],
)
def test_disallowed_function_power(submission: str, message: str) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x"], custom_functions=["f"]
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert message in result.error


def test_function_named_variable_can_be_raised_to_a_power() -> None:
    assert psu.convert_string_to_sympy(
        "sin^2(x)", ["sin", "x"], allow_trig_functions=False
    ) == sympy.Symbol("sin") ** 2 * sympy.Symbol("x")


@pytest.mark.parametrize(
    ("submission", "mathjson", "message"),
    [
        ("s i n ^2(x)", ["Power", ["Sin", "x"], 2], None),
        ("s i n ^-1(x)", ["Power", ["Sin", "x"], -1], None),
        ("s i n ^\u22121(x)", ["Power", ["Sin", "x"], -1], None),
        ("s i n ^-2(x)", ["Power", ["Sin", "x"], -2], "positive integer literal"),
        ("c s c ^-1(x)", ["Power", ["Csc", "x"], -1], None),
        ("l n ^2(x)", ["Power", ["Ln", "x"], 2], "Only sin, cos"),
        ("f ^2(x)", ["Power", ["Apply", "f", "x"], 2], "Only sin, cos"),
        ("s i n ^2j", ["Power", ["Sin", "x"], 2], "positive integer literal"),
        ("s i n ^2 * x", ["Power", ["Sin", "x"], 2], "syntax error"),
        ("sin(x)^-1", ["Power", ["Sin", "x"], -1], None),
    ],
)
def test_mathjson_function_power_syntax(
    submission: str, mathjson: list[Any], message: str | None
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission,
        ["x"],
        custom_functions=["f"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(mathjson),
    )

    if message is None:
        assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    else:
        assert isinstance(result, psu.SympyParseFailure)
        assert message in result.error


@pytest.mark.parametrize(
    ("submission", "mathjson", "expected"),
    [
        (
            "sin(x)^-1 + sin^-1(y)",
            ["Add", ["Power", ["Sin", "x"], -1], ["Power", ["Sin", "y"], -1]],
            1 / sympy.sin(sympy.Symbol("x")) + sympy.asin(sympy.Symbol("y")),
        ),
        (
            "sin^-1(x) + sin(y)^-1",
            ["Add", ["Power", ["Sin", "x"], -1], ["Power", ["Sin", "y"], -1]],
            sympy.asin(sympy.Symbol("x")) + 1 / sympy.sin(sympy.Symbol("y")),
        ),
        (
            "asin(x) + sin^-1(y)",
            ["Add", ["Arcsin", "x"], ["Power", ["Sin", "y"], -1]],
            sympy.asin(sympy.Symbol("x")) + sympy.asin(sympy.Symbol("y")),
        ),
    ],
)
def test_mathjson_inverse_shorthand_preserves_completed_call_power(
    submission: str, mathjson: list[Any], expected: sympy.Expr
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission,
        ["x", "y"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(mathjson),
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


@pytest.mark.parametrize(
    ("function", "mathjson_name", "inverse", "inverse_json_name"),
    [
        ("sin", "Sin", sympy.asin, "Arcsin"),
        ("cos", "Cos", sympy.acos, "Arccos"),
        ("tan", "Tan", sympy.atan, "Arctan"),
        ("csc", "Csc", sympy.acsc, "Arccsc"),
        ("sec", "Sec", sympy.asec, "Arcsec"),
        ("cot", "Cot", sympy.acot, "Arccot"),
    ],
)
def test_mathjson_inverse_trig_shorthand_round_trips(
    function: str,
    mathjson_name: str,
    inverse: Callable[[sympy.Expr], sympy.Expr],
    inverse_json_name: str,
) -> None:
    result = psu.try_parse_symbolic_submission(
        f"{function}^-1(x)",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(["Power", [mathjson_name, "x"], -1]),
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == inverse(sympy.Symbol("x"))
    assert result.mathjson is not None
    assert json.loads(result.mathjson) == [inverse_json_name, "x"]


@pytest.mark.parametrize("simplify_expression", [True, False])
def test_evaluate_with_set_variables(*, simplify_expression: bool) -> None:
    locals_for_eval: psu.LocalsForEval = {
        "functions": {},
        "variables": {
            "A": sympy.FiniteSet(1, 2),
            "B": sympy.FiniteSet(2, 3),
        },
        "helpers": {},
    }

    result, _ = psu.evaluate_with_source(
        "A - B",
        locals_for_eval,
        allow_sets=True,
        simplify_expression=simplify_expression,
    )

    if simplify_expression:
        assert result == sympy.FiniteSet(1)
    else:
        assert isinstance(result, sympy.Complement)
        assert result.doit() == sympy.FiniteSet(1)


class TestSympy:
    SYMBOL_NAMES = ("n", "m", "alpha", "\u03bc0")
    M, N, ALPHA, MU0 = sympy.symbols("m n alpha mu0")

    FUNCTION_NAMES = ("f", "g", "beef", "\u03c6")
    # Any annotations here to ignore annoying typechecking complaining
    F: Any = sympy.Function("f")
    G: Any = sympy.Function("g")
    BEEF: Any = sympy.Function("beef")
    PHI: Any = sympy.Function("phi")

    CUSTOM_FUNCTION_PAIRS = (
        ("f(1) + g(2)", F(1) + G(2)),
        ("f(g(n), 1)", F(G(N), 1)),
        ("f(1) + g(2, 3) + sin n", F(1) + G(2, 3) + sympy.sin(N)),
        ("beef(m + n)", BEEF(N + M)),
        ("beef(n) + f(m)", BEEF(N) + F(M)),
        ("\u03c6(\u03bc0)", PHI(MU0)),
    )

    INCORRECT_FUNCTION_PAIRS = (
        ("f(1) + g(2)", F(1) + G(2, 3)),
        ("f(1) + g(2)", G(1) + F(2)),
    )

    EXPR_PAIRS = (
        # Test unicode conversion
        ("1+\u03bc0", MU0 + 1),
        ("m \u2212 n", M - N),
        ("m - \uff08n + m\uff09", -N),
        ("m \uff0b n", N + M),
        # Normal test cases
        ("Max(m,n)", sympy.Max(N, M)),
        ("min(alpha, m, n)", sympy.Min(N, M, ALPHA)),
        ("max(m)", M),
        ("max(m,n)", sympy.Max(N, M)),
        ("abs(sign(alpha))", sympy.Abs(sympy.sign(ALPHA))),
        ("Abs(alpha)", sympy.Abs(ALPHA)),
        ("abs(n) * sgn(n)", sympy.Abs(N) * sympy.sign(N)),
        ("n alpha", ALPHA * N),
        ("n * (log(2n))^2", N * (sympy.log(2 * N) ** 2)),
        ("e^(pi * i)", -1),
        ("infty", sympy.oo),
        ("infty + 99", sympy.oo + 99),
        ("-infty", -sympy.oo),
        ("-infty + 99", -sympy.oo),
        ("n \u2212 m", N - M),
        ("n/-m", -N / M),
        ("n / 2", N / 2),
        ("3^m + 4", 3**M + 4),
        ("nm^(-1)", N / M),
        ("factorial(3m)", sympy.factorial(3 * M)),
        ("m! + n", sympy.factorial(M) + N),
        ("5mn sin m + arccos 3n", 5 * M * N * sympy.sin(M) + sympy.acos(3 * N)),
        ("sin**2 (m)", sympy.sin(M) ** 2),
        ("sin 5n", sympy.sin(5 * N)),
        ("pi", sympy.pi),
        ("+5n", 5 * N),
        ("-5n", -5 * N),
        ("4n + 2m", 4 * N + 2 * M),
        ("n * m", M * N),
        ("m - 1", M - 1),
        ("m**2 + n**2 - 4 * n", M * M + N * N - 4 * N),
        (
            "n * sin(7*m) + m**2 * cos(6*n)",
            N * sympy.sin(M * 7) + M * M * sympy.cos(N * 6),
        ),
        ("3jn", sympy.I * 3 * N),
        ("i * n + m", sympy.I * N + M),
        ("i * i * n", -N),
        ("sqrt(100)", sympy.sympify(10)),
        ("cos(m)", sympy.cos(M)),
        ("sin(m)", sympy.sin(M)),
        ("tan(m)", sympy.tan(M)),
        ("arccos(m)", sympy.acos(M)),
        ("arcsin(m)", sympy.asin(M)),
        ("arctan(m)", sympy.atan(M)),
        ("acos(m)", sympy.acos(M)),
        ("asin(m)", sympy.asin(M)),
        ("atan(m)", sympy.atan(M)),
        ("arctan2(m, n)", sympy.atan2(M, N)),
        ("atan2(m, n)", sympy.atan2(M, N)),
        ("csc(m)", sympy.csc(M)),
        ("sec(m)", sympy.sec(M)),
        ("cot(m)", sympy.cot(M)),
        ("ln(m)", sympy.log(M)),
        ("atanh(m)", sympy.atanh(M)),
        ("asinh(m)", sympy.asinh(M)),
        ("acosh(m)", sympy.acosh(M)),
        ("tanh(m)", sympy.tanh(M)),
        ("sinh(m)", sympy.sinh(M)),
        ("cosh(m)", sympy.cosh(M)),
    )

    SET_EXPR_PAIRS = (
        # basic sets
        ("{}", sympy.EmptySet),
        ("{1}", sympy.FiniteSet(1)),
        ("{1, 2, 3}", sympy.FiniteSet(1, 2, 3)),
        ("({1, 2, 3})", sympy.FiniteSet(1, 2, 3)),
        # finite intervals
        ("(1, 2)", sympy.Interval.open(1, 2)),
        ("(1, 2]", sympy.Interval.Lopen(1, 2)),
        ("[1, 2)", sympy.Interval.Ropen(1, 2)),
        ("[1, 2]", sympy.Interval(1, 2)),
        # non-finite intervals
        ("[-oo, 1]", sympy.Interval(-sympy.oo, 1)),
        ("(-oo, 1]", sympy.Interval.Lopen(-sympy.oo, 1)),
        ("[-oo, 1)", sympy.Interval.Ropen(-sympy.oo, 1)),
        ("(-oo, 1)", sympy.Interval.open(-sympy.oo, 1)),
        ("[-infty, infty]", sympy.Interval(-sympy.oo, sympy.oo)),
        ("[1, oo]", sympy.Interval(1, sympy.oo)),
        ("(1, oo]", sympy.Interval.Lopen(1, sympy.oo)),
        ("[1, oo)", sympy.Interval.Ropen(1, sympy.oo)),
        ("(1, oo)", sympy.Interval.open(1, sympy.oo)),
        # function interval endpoints
        ("[sin(m), 2]", sympy.Interval(sympy.sin(M), 2)),
        ("(sin(m), 2]", sympy.Interval.Lopen(sympy.sin(M), 2)),
        ("[sin(m), 2)", sympy.Interval.Ropen(sympy.sin(M), 2)),
        ("(sin(m), 2)", sympy.Interval.open(sympy.sin(M), 2)),
        ("(2, sin(m))", sympy.Interval.open(2, sympy.sin(M))),
        ("(2, sin(m)]", sympy.Interval.Lopen(2, sympy.sin(M))),
        ("[2, sin(m))", sympy.Interval.Ropen(2, sympy.sin(M))),
        ("[2, sin(m)]", sympy.Interval(2, sympy.sin(M))),
        # set parenthesis, oop, and set operations
        ("([1, 2])", sympy.Interval(1, 2)),
        (
            "(({1, 2, 3}) U ([1, 2]))",
            sympy.Union(sympy.FiniteSet(1, 2, 3), sympy.Interval(1, 2)),
        ),
        (
            "[m, 2] U (m + 2, 4]",
            sympy.Union(sympy.Interval(M, 2), sympy.Interval.Lopen(M + 2, 4)),
        ),
        ("{1} ∪ {2}", sympy.FiniteSet(1, 2)),  # ruff:ignore[ambiguous-unicode-character-string]
        ("{1, 2} ∩ {2, 3}", sympy.FiniteSet(2)),
        ("{1, 2} - {2, 3}", sympy.FiniteSet(1)),
        ("{1, 2} \\ {2, 3}", sympy.FiniteSet(1)),
        ("{1, 2} \u2216 {2, 3}", sympy.FiniteSet(1)),
        ("{1, 2} + {2, 3}", sympy.FiniteSet(1, 2, 3)),
        ("{m} - {n}", sympy.Complement(sympy.FiniteSet(M), sympy.FiniteSet(N))),
        (
            "[0, 1] - {m}",
            sympy.Complement(sympy.Interval(0, 1), sympy.FiniteSet(M)),
        ),
        (
            "({m, 3} U (m + 1, 4])",
            sympy.Union(sympy.FiniteSet(3, M), sympy.Interval.Lopen(M + 1, 4)),
        ),
        (
            "({m, 3} U (m + 1, 4]) & {m, 4}",
            sympy.Intersection(
                sympy.FiniteSet(4, M),
                sympy.Union(sympy.FiniteSet(3, M), sympy.Interval.Lopen(M + 1, 4)),
            ),
        ),
        (
            "(({m, 3} U (m + 1, 4]) & {m, 4})",
            sympy.Intersection(
                sympy.FiniteSet(4, M),
                sympy.Union(sympy.FiniteSet(3, M), sympy.Interval.Lopen(M + 1, 4)),
            ),
        ),
        (
            "(sin((m/2) + 1), cos(m - 1)]",
            sympy.Interval.Lopen(sympy.sin(M / 2 + 1), sympy.cos(M - 1)),
        ),
        (
            "[f(m + 1), g(f(m) + 1)]",
            sympy.Interval(F(M + 1), G(F(M) + 1)),
        ),
        # nested sets
        ("{1, 1}", sympy.FiniteSet(1)),
        ("{1, {2, 3}}", sympy.FiniteSet(1, sympy.FiniteSet(2, 3))),
        ("{1, (2, 3)}", sympy.FiniteSet(1, sympy.Interval.open(2, 3))),
        ("{1, (2, 3]}", sympy.FiniteSet(1, sympy.Interval.Lopen(2, 3))),
        ("{1, [2, 3)}", sympy.FiniteSet(1, sympy.Interval.Ropen(2, 3))),
        ("{1, [2, 3]}", sympy.FiniteSet(1, sympy.Interval(2, 3))),
        (
            "{ {}, {{}, {}} }",
            sympy.FiniteSet(
                sympy.EmptySet, sympy.FiniteSet(sympy.EmptySet, sympy.EmptySet)
            ),
        ),
    )

    # Using string-based comparisons here to bypass sympy's default simplification behavior
    # Note that even simplification disabled, we expect some basic normalizations like alphabetic sorting of expressions
    NO_SIMPLIFICATION_EXPR_PAIRS = (
        ("sin(atan(n))", "sin(atan(n))"),
        ("sin atan n", "sin(atan(n))"),
        ("ln(e**2)", "log(E**2)"),
        ("-infty + 99", "-oo + 99"),
        ("sin(arctan(n))", "sin(atan(n))"),
        ("2n-m+m-n", "-m + m - n + 2*n"),
    )

    @pytest.mark.parametrize(("a_sub", "ref"), NO_SIMPLIFICATION_EXPR_PAIRS)
    def test_no_simplification(self, a_sub: str, ref: str) -> None:
        assert ref == str(
            psu.convert_string_to_sympy(
                a_sub,
                self.SYMBOL_NAMES,
                simplify_expression=False,
            )
        )

    @pytest.mark.parametrize(("a_sub", "sympy_ref"), CUSTOM_FUNCTION_PAIRS)
    def test_custom_function_conversion(
        self, a_sub: str, sympy_ref: sympy.Expr
    ) -> None:
        assert sympy_ref == psu.convert_string_to_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_complex=True,
            custom_functions=self.FUNCTION_NAMES,
        )

    @pytest.mark.parametrize(("a_sub", "sympy_ref"), INCORRECT_FUNCTION_PAIRS)
    def test_custom_function_incorrect(self, a_sub: str, sympy_ref: sympy.Expr) -> None:
        assert sympy_ref != psu.convert_string_to_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_complex=True,
            custom_functions=self.FUNCTION_NAMES,
        )

    @pytest.mark.parametrize(("a_sub", "sympy_ref"), EXPR_PAIRS)
    def test_string_conversion(self, a_sub: str, sympy_ref: sympy.Expr) -> None:
        assert sympy_ref == psu.convert_string_to_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_complex=True,
        )

    @pytest.mark.parametrize(("a_sub", "sympy_ref"), SET_EXPR_PAIRS)
    def test_sets_string_conversion(self, a_sub: str, sympy_ref: sympy.Expr) -> None:
        assert sympy_ref == psu.convert_string_to_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_sets=True,
            custom_functions=self.FUNCTION_NAMES,
        )

    @pytest.mark.parametrize(
        ("a_sub", "operation_type", "evaluated_result"),
        [
            ("{1} U {2}", sympy.Union, sympy.FiniteSet(1, 2)),
            ("{1} cup {2}", sympy.Union, sympy.FiniteSet(1, 2)),
            ("{1} ∪ {2}", sympy.Union, sympy.FiniteSet(1, 2)),  # ruff:ignore[ambiguous-unicode-character-string]
            ("{1} | {2}", sympy.Union, sympy.FiniteSet(1, 2)),
            ("{1, 2} cap {2}", sympy.Intersection, sympy.FiniteSet(2)),
            ("{1, 2} ∩ {2}", sympy.Intersection, sympy.FiniteSet(2)),
            ("{1, 2} & {2}", sympy.Intersection, sympy.FiniteSet(2)),
            ("{1} + {2}", sympy.Union, sympy.FiniteSet(1, 2)),
            ("{1, 2} - {2}", sympy.Complement, sympy.FiniteSet(1)),
            ("{1, 2} \\ {2}", sympy.Complement, sympy.FiniteSet(1)),
            ("{1, 2} \u2216 {2}", sympy.Complement, sympy.FiniteSet(1)),
            ("Union({1}, {2})", sympy.Union, sympy.FiniteSet(1, 2)),
            (
                "Intersection({1, 2}, {2})",
                sympy.Intersection,
                sympy.FiniteSet(2),
            ),
            (
                "Complement({1, 2}, {2})",
                sympy.Complement,
                sympy.FiniteSet(1),
            ),
            (
                "({1} U {2}) - ({2} & {2, 3})",
                sympy.Complement,
                sympy.FiniteSet(1),
            ),
            (
                "({1} U {2}) \\ ({2} & {2, 3})",
                sympy.Complement,
                sympy.FiniteSet(1),
            ),
        ],
    )
    def test_set_operations_are_preserved_without_simplification(
        self,
        a_sub: str,
        operation_type: type[sympy.Set],
        evaluated_result: sympy.Set,
    ) -> None:
        result = psu.convert_string_to_sympy(
            a_sub,
            simplify_expression=False,
            allow_sets=True,
        )

        assert isinstance(result, operation_type)
        assert result.doit() == evaluated_result

    def test_set_subtraction_ignores_custom_complement(self) -> None:
        result = psu.convert_string_to_sympy(
            "{1, 2} - {2}",
            simplify_expression=False,
            allow_sets=True,
            custom_functions=["Complement"],
        )

        assert isinstance(result, sympy.Complement)
        assert result.doit() == sympy.FiniteSet(1)

    @pytest.mark.parametrize("simplify_expression", [True, False])
    @pytest.mark.parametrize(
        ("a_sub", "sympy_ref"),
        [
            (
                "Reals - {0}",
                sympy.Complement(sympy.S.Reals, sympy.FiniteSet(0)),
            ),
            ("Integers & [0, 2]", sympy.Range(0, 3)),
        ],
    )
    def test_named_set_domains(
        self, a_sub: str, sympy_ref: sympy.Set, *, simplify_expression: bool
    ) -> None:
        result = psu.convert_string_to_sympy(
            a_sub,
            simplify_expression=simplify_expression,
            allow_sets=True,
        )
        if simplify_expression:
            assert result == sympy_ref
        else:
            assert isinstance(result, (sympy.Complement, sympy.Intersection))
            assert result.doit() == sympy_ref

    @pytest.mark.parametrize("a_pair", EXPR_PAIRS)
    def test_valid_format(self, a_pair: tuple[str, sympy.Expr]) -> None:
        a_sub, _ = a_pair
        assert (
            psu.validate_string_as_sympy(a_sub, self.SYMBOL_NAMES, allow_complex=True)
            is None
        )

    @pytest.mark.parametrize("a_pair", SET_EXPR_PAIRS)
    def test_sets_valid_format(self, a_pair: tuple[str, sympy.Expr]) -> None:
        a_sub, _ = a_pair
        assert (
            psu.validate_string_as_sympy(
                a_sub,
                self.SYMBOL_NAMES,
                allow_sets=True,
                custom_functions=list(self.FUNCTION_NAMES),
            )
            is None
        )

    @pytest.mark.parametrize(("a_sub", "sympy_ref"), EXPR_PAIRS)
    def test_try_parse_string_as_sympy(self, a_sub: str, sympy_ref: sympy.Expr) -> None:
        assert psu.SympyParseSuccess(sympy_ref) == psu.try_parse_string_as_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_complex=True,
        )

    @pytest.mark.parametrize(
        ("text", "expected"),
        list(
            dict(
                [(text, expected) for text, expected in SET_EXPR_PAIRS]
                + [
                    (text.replace(" ", ""), expected)
                    for text, expected in SET_EXPR_PAIRS
                ]
            ).items()
        ),
    )
    def test_sets_try_parse_string_as_sympy(
        self, text: str, expected: sympy.Expr
    ) -> None:
        assert psu.SympyParseSuccess(expected) == psu.try_parse_string_as_sympy(
            text,
            self.SYMBOL_NAMES,
            allow_sets=True,
            custom_functions=list(self.FUNCTION_NAMES),
        )

    @pytest.mark.parametrize("simplify_expression", [True, False])
    @pytest.mark.parametrize(
        "operator",
        [
            "U",
            "cup",
            "∪",  # ruff:ignore[ambiguous-unicode-character-string]
            "|",
            "cap",
            "∩",
            "&",
        ],
    )
    def test_set_operators_reject_scalar_variables(
        self, operator: str, *, simplify_expression: bool
    ) -> None:
        text = f"x {operator} y"
        result = psu.try_parse_string_as_sympy(
            text,
            ["x", "y"],
            allow_sets=True,
            simplify_expression=simplify_expression,
        )

        assert isinstance(result, psu.SympyParseFailure)
        assert "expecting a set, but got a number" in result.error
        assert (
            f"<pre>{psu.point_to_error(text, text.index(operator))}</pre>"
            in result.error
        )

    @pytest.mark.parametrize("simplify_expression", [True, False])
    def test_set_operators_accept_sets_containing_scalar_variables(
        self, *, simplify_expression: bool
    ) -> None:
        result = psu.try_parse_string_as_sympy(
            "{x} U {y}",
            ["x", "y"],
            allow_sets=True,
            simplify_expression=simplify_expression,
        )

        x, y = sympy.symbols("x y")
        assert isinstance(result, psu.SympyParseSuccess)
        if simplify_expression:
            assert result.expr == sympy.FiniteSet(x, y)
        else:
            assert isinstance(result.expr, sympy.Union)
            assert result.expr.doit() == sympy.FiniteSet(x, y)

    def test_try_parse_string_as_sympy_returns_failure(self) -> None:
        result = psu.try_parse_string_as_sympy("0.1", self.SYMBOL_NAMES)
        assert isinstance(result, psu.SympyParseFailure)
        assert (
            result.error == "Your answer contains the floating-point number 0.1. "
            "All numbers must be expressed as integers (or ratios of integers)."
        )

    @pytest.mark.parametrize(
        ("a_sub", "sympy_ref"),
        [("i", sympy.I), ("j", sympy.I), ("i*i", -1), ("j*j", -1)],
    )
    def test_string_conversion_no_complex(
        self, a_sub: str, sympy_ref: sympy.Expr
    ) -> None:
        assert sympy_ref != psu.convert_string_to_sympy(
            a_sub, ["i", "j"], allow_complex=False
        )

    @pytest.mark.parametrize(
        ("a_sub", "variables", "allow_complex", "expected", "expected_error"),
        [
            # See https://github.com/PrairieLearn/PrairieLearn/issues/13661 for additional details.
            ("3j", ["j"], False, 3 * sympy.Symbol("j"), None),
            ("3J", ["J"], False, 3 * sympy.Symbol("J"), None),  # Uppercase
            (
                "3j",
                ["n"],
                True,
                3 * sympy.I,
                None,
            ),  # Ensure complex numbers still work when allowed
            ("3j", ["x"], False, None, psu.HasInvalidSymbolError),  # j not declared
            ("3e5j", ["j"], False, None, psu.HasFloatError),  # Scientific notation
        ],
    )
    def test_j_complex_literal_handling(
        self,
        a_sub: str,
        variables: list[str],
        allow_complex: bool,  # ruff:ignore[boolean-type-hint-positional-argument]
        expected: sympy.Expr | None,
        expected_error: type[psu.BaseSympyError] | None,
    ) -> None:
        if expected_error is not None:
            with pytest.raises(expected_error):
                psu.convert_string_to_sympy(
                    a_sub, variables, allow_complex=allow_complex
                )
        else:
            result = psu.convert_string_to_sympy(
                a_sub, variables, allow_complex=allow_complex
            )
            assert result == expected

    @pytest.mark.parametrize(
        "test",
        [
            "min(-n, -m, m)",
            "arctan2(m, n)",
            "cos(m)",
            "U(m)",
            "FiniteSet(m)",
            "Union()",
            "Intersection(m)",
            "Interval(m, m)",
        ],
    )
    def test_sets_disabled_does_not_break_function_calls(self, test: str) -> None:
        # technically this is redundant with some
        out = psu.try_parse_string_as_sympy(
            test,
            ["n", "m"],
            custom_functions=["U", "FiniteSet", "Union", "Interval", "Intersection"],
            allow_sets=False,
        )
        assert isinstance(out, psu.SympyParseSuccess), f'broke on "{test}": {out}'

    @pytest.mark.parametrize(
        ("a_sub", "variables", "expected"),
        [
            # See https://github.com/PrairieLearn/PrairieLearn/issues/11709 for additional details.
            ("2e+3", None, 2 * sympy.E + 3),
            ("2e-3", None, 2 * sympy.E - 3),
            ("2E+3", ["E"], 2 * sympy.Symbol("E") + 3),
            ("2E-3", ["E"], 2 * sympy.Symbol("E") - 3),
        ],
    )
    def test_scientific_notation_with_sign_as_euler(
        self, a_sub: str, variables: list[str] | None, expected: sympy.Expr
    ) -> None:
        result = psu.convert_string_to_sympy(a_sub, variables, allow_complex=True)
        assert result == expected

    def test_string_conversion_complex_conflict(self) -> None:
        """
        Check for no issues in the case where complex is not
        allowed and variable is named "I".
        """
        a_sub = "2I"
        var = sympy.symbols("I")
        ref_expr = 2 * var

        assert ref_expr == psu.convert_string_to_sympy(
            a_sub, ["I"], allow_complex=False
        )

        assert ref_expr == psu.json_to_sympy(psu.sympy_to_json(ref_expr))

    @pytest.mark.parametrize("sympy_expr", [out for _, out in SET_EXPR_PAIRS])
    def test_sets_json_conversion(self, sympy_expr: sympy.Set) -> None:
        assert sympy_expr == psu.json_to_sympy(
            psu.sympy_to_json(sympy_expr, allow_sets=True), allow_sets=True
        )

    def test_tuple_json_conversion(self) -> None:
        expression = sympy.FiniteSet(sympy.Tuple(1, 2))

        encoded = psu.sympy_to_json(expression, allow_sets=True)

        assert "_pl_Tuple" in encoded["_value"]
        assert psu.json_to_sympy(encoded, allow_sets=True) == expression

    def test_unsimplified_set_json_conversion_preserves_operation(self) -> None:
        constant = sympy.Add(sympy.E, sympy.I, evaluate=False)
        expression = sympy.Complement(
            sympy.FiniteSet(2, constant),
            sympy.FiniteSet(constant),
            evaluate=False,
        )

        encoded = psu.sympy_to_json(expression, allow_sets=True)
        restored = psu.json_to_sympy(
            encoded,
            allow_sets=True,
            simplify_expression=False,
        )

        assert restored == expression

    @pytest.mark.parametrize("simplify_expression", [True, False])
    @pytest.mark.parametrize("operator", ["|", "&"])
    def test_legacy_scalar_set_operator_json_conversion(
        self, operator: str, *, simplify_expression: bool
    ) -> None:
        legacy_json: psu.SympyJson = {
            "_type": "sympy",
            "_value": f"x {operator} y",
            "_variables": ["x", "y"],
        }
        x, y = sympy.symbols("x y")
        expected = x | y if operator == "|" else x & y

        assert (
            psu.json_to_sympy(
                legacy_json,
                allow_sets=True,
                simplify_expression=simplify_expression,
            )
            == expected
        )

    def test_sets_json_conversion_requires_sets_enabled(self) -> None:
        with pytest.raises(psu.HasSetNotationError):
            psu.sympy_to_json(sympy.Interval(0, 1))

    @pytest.mark.parametrize(
        ("fn_name", "fn_args"),
        [
            ("FiniteSet", (M,)),
            ("Interval", (0, 1)),
            ("Union", (sympy.EmptySet, sympy.EmptySet)),
            ("Intersection", (sympy.EmptySet, sympy.EmptySet)),
        ],
    )
    def test_sets_reserveds_respected_by_json_conversion(
        self,
        fn_name: str,
        fn_args: tuple[Any, ...],
    ) -> None:
        expr = sympy.Function(fn_name)(*fn_args)
        assert isinstance(expr, sympy.Basic)

        without_sets = psu.sympy_to_json(expr, allow_sets=False)
        with_sets = psu.sympy_to_json(expr, allow_sets=True)

        assert without_sets["_custom_functions"] == [fn_name]  # type: ignore
        assert with_sets["_custom_functions"] == []  # type: ignore

    @pytest.mark.parametrize("simplify_expression", [True, False])
    def test_custom_complement_round_trips_with_sets(
        self, *, simplify_expression: bool
    ) -> None:
        x = sympy.Symbol("x")
        expected = sympy.Function("Complement")(x)

        parsed = psu.convert_string_to_sympy(
            "Complement(x)",
            ["x"],
            allow_sets=True,
            custom_functions=["Complement"],
            simplify_expression=simplify_expression,
        )
        encoded = psu.sympy_to_json(parsed, allow_sets=True)

        assert parsed == expected
        assert encoded.get("_custom_functions") == ["Complement"]
        assert (
            psu.json_to_sympy(
                encoded,
                allow_sets=True,
                simplify_expression=simplify_expression,
            )
            == expected
        )

    def test_sets_reserveds_are_custom_functions_by_default(self) -> None:
        x = sympy.Symbol("x")
        union = sympy.Function("Union")
        expr = union(x)

        assert psu.json_to_sympy(psu.sympy_to_json(expr)) == expr

    @pytest.mark.parametrize(
        "sympy_expr",
        [
            sympy.symbols("U"),
            sympy.symbols("FiniteSet"),
            sympy.symbols("Interval"),
            sympy.symbols("Union"),
            sympy.symbols("Intersection"),
            sympy.symbols("Complement"),
        ],
    )
    def test_sets_disabled_reserveds_pass_json_conversion(
        self, sympy_expr: sympy.Expr
    ) -> None:
        assert sympy_expr == psu.json_to_sympy(
            psu.sympy_to_json(sympy_expr, allow_sets=False),
            allow_sets=False,
        )

    @pytest.mark.parametrize(
        ("a_pair", "custom_functions"),
        tuple(
            chain(
                zip(EXPR_PAIRS, repeat(None)),
                zip(CUSTOM_FUNCTION_PAIRS, repeat(FUNCTION_NAMES)),
            )
        ),
    )
    @pytest.mark.parametrize("remove_assumptions", [True, False])
    def test_json_conversion(
        self,
        a_pair: tuple[str, sympy.Expr],
        custom_functions: list[str] | None,
        remove_assumptions: bool,  # ruff:ignore[boolean-type-hint-positional-argument]
    ) -> None:
        a_sub, _ = a_pair
        sympy_expr = psu.convert_string_to_sympy(
            a_sub,
            self.SYMBOL_NAMES,
            allow_complex=True,
            custom_functions=custom_functions,
        )
        # Check that json serialization works
        json_dict = psu.sympy_to_json(sympy_expr)

        if remove_assumptions:
            json_dict.pop("_assumptions")

        json_expr = json.dumps(json_dict, allow_nan=False)

        # Check equivalence after converting back
        json_converted_expr = psu.json_to_sympy(json.loads(json_expr))

        assert sympy_expr == json_converted_expr

    @pytest.mark.parametrize(
        ("assumptions", "expression_str"),
        [
            ({"x": {"positive": True}, "y": {"real": True}}, "(x**2)**(1/2) + y"),
            ({"x": {"positive": False}, "z": {"complex": True}}, "z^2 + y - x"),
            (
                {
                    "x": {"positive": False},
                    "y": {"positive": True},
                    "z": {"positive": True},
                },
                "z^2 + y^2 - x**3",
            ),
            ({}, "z^2 + y - x"),
        ],
    )
    def test_assumption_conversion(
        self, assumptions: dict[str, dict[str, Any]], expression_str: str
    ) -> None:
        sympy_expr = psu.convert_string_to_sympy(
            expression_str,
            ["x", "y", "z"],
            allow_complex=True,
            assumptions=assumptions,
        )

        json_expr = json.dumps(psu.sympy_to_json(sympy_expr), allow_nan=False)

        # Check equivalence after converting back
        json_converted_expr = psu.json_to_sympy(json.loads(json_expr))
        assert sympy_expr == json_converted_expr
        assert sympy_expr.assumptions0 == json_converted_expr.assumptions0

        # Ensure this works with to_json/from_json as well
        assert sympy_expr == pl.from_json(pl.to_json(sympy_expr))

    @pytest.mark.parametrize(
        ("matrix"),
        [
            sympy.Matrix([[1, -1], [3, 4], [0, 2]]),  # rectangular matrix
            sympy.Matrix([[sympy.Symbol("x")]]),  # matrix with symbols
            sympy.Matrix([[]]),  # empty matrix
        ],
    )
    def test_matrix_conversion(self, matrix: sympy.Matrix) -> None:
        # Check equivalence after converting back
        assert matrix == pl.from_json(pl.to_json(matrix))

    @pytest.mark.parametrize(
        ("expr", "bad_assumptions"),
        [
            ("f(1)", {"f": {}}),
            ("x+5", {"x": {}}),
        ],
    )
    def test_bad_assumption_conversion(
        self, expr: str, bad_assumptions: psu.AssumptionsDictT
    ) -> None:
        with pytest.raises(psu.HasInvalidAssumptionError):
            psu.convert_string_to_sympy(
                expr,
                custom_functions=["f"],
                variables=["y"],
                assumptions=bad_assumptions,
            )


class TestAllowExtraSymbols:
    @pytest.mark.parametrize(
        ("expr", "variables", "expected_symbols"),
        [
            ("n*log(n) + m", None, {"m", "n"}),
            ("x + y", ["x"], {"x", "y"}),
            # Builtin constants are resolved, not treated as free symbols.
            ("2*e + n", None, {"n"}),
            # Greek letters are normalized to their spelled-out names.
            ("α + n", None, {"alpha", "n"}),  # ruff:ignore[ambiguous-unicode-character-string]
            # Unknown names followed by parentheses are implicit multiplication,
            # not function calls.
            ("f(n)", None, {"f", "n"}),
        ],
    )
    def test_extra_symbols_allowed(
        self, expr: str, variables: list[str] | None, expected_symbols: set[str]
    ) -> None:
        result = psu.convert_string_to_sympy(expr, variables, allow_extra_symbols=True)
        assert {str(symbol) for symbol in result.free_symbols} == expected_symbols

    def test_other_errors_still_raised(self) -> None:
        with pytest.raises(psu.HasParseError):
            psu.convert_string_to_sympy("n**", allow_extra_symbols=True)
        with pytest.raises(psu.HasFloatError):
            psu.convert_string_to_sympy("3.5*n", allow_extra_symbols=True)


class TestExceptions:
    VARIABLES: tuple[str] = ("n",)

    COMPLEX_CASES = ("i", "5 * i", "j", "I")
    # Expressions that evaluate to complex numbers without containing an explicit
    # imaginary unit. These are important to test with simplify_expression=False,
    # where evaluateFalse keeps expressions like sqrt(-2) unevaluated.
    IMPLICIT_COMPLEX_CASES = ("sqrt(-2)", "sqrt(-1)", "(-2)^(1/2)", "sqrt(-2) + 3")
    NO_FLOATS_CASES = ("3.5", "4.2n", "3.5*n", "3.14159*n**2", "sin(2.3)")
    INVALID_EXPRESSION_CASES = (
        "5==5",
        "5!=5",
        "5>5",
        "5<5",
        "5>=5",
        "5<=5",
        "n***",
    )
    INVALID_FUNCTION_CASES = ("eval(n)", "f(n)", "g(n)+cos(n)", "dir(n)", "sin(f(n))")
    INVALID_VARIABLE_CASES = ("x", "exp(y)", "z*n")
    FUNCTION_NOT_CALLED_CASES = ("2+exp", "cos*n")
    INVALID_PARSE_CASES = ("(", "n**", "n**2+", "!")
    INVALID_ESCAPE_CASES = ("\\", "n + 2 \\", "2 \\", "1\uff3c2")
    INVALID_COMMENT_CASES = ("#", "n + 2 # comment", "# x", "1\uff032")

    # Test exception cases

    @pytest.mark.parametrize("a_sub", COMPLEX_CASES)
    def test_not_allowed_complex(self, a_sub: str) -> None:
        with pytest.raises((psu.HasComplexError, psu.HasInvalidSymbolError)):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES, allow_complex=False)

    @pytest.mark.parametrize("a_sub", IMPLICIT_COMPLEX_CASES)
    def test_not_allowed_implicit_complex_no_simplify(self, a_sub: str) -> None:
        """Expressions like sqrt(-2) must raise HasComplexError even with simplify_expression=False."""
        with pytest.raises(psu.HasComplexError):
            psu.convert_string_to_sympy(
                a_sub, self.VARIABLES, allow_complex=False, simplify_expression=False
            )

    @pytest.mark.parametrize("a_sub", IMPLICIT_COMPLEX_CASES)
    def test_not_allowed_implicit_complex_with_simplify(self, a_sub: str) -> None:
        with pytest.raises(psu.HasComplexError):
            psu.convert_string_to_sympy(
                a_sub, self.VARIABLES, allow_complex=False, simplify_expression=True
            )

    @pytest.mark.parametrize("simplify_expression", [True, False])
    def test_complex_cube_root(self, *, simplify_expression: bool) -> None:
        with pytest.raises(psu.HasComplexError):
            psu.convert_string_to_sympy(
                "(-8)**(1/3)",
                self.VARIABLES,
                allow_complex=False,
                simplify_expression=simplify_expression,
            )

        psu.convert_string_to_sympy(
            "(-8)**(1/3)",
            self.VARIABLES,
            allow_complex=True,
            simplify_expression=simplify_expression,
        )

    @pytest.mark.parametrize(
        "text",
        [
            "∪",  # ruff:ignore[ambiguous-unicode-character-string]
            "∩",
            "&",
            "|",
            "{}",
            "1 ∪ 2",  # ruff:ignore[ambiguous-unicode-character-string]
            "1 ∩ 2",
            "1 & 2",
            "1 | 2",
            "{1, 2, 3}",
            "(0, 1)",
            "(0, 1]",
            "[0, 1)",
            "[0, 1]",
        ],
    )
    def test_sets_notation_specific_syntax_rejected_when_disabled(
        self, text: str
    ) -> None:
        with pytest.raises(psu.HasSetNotationError):
            psu.convert_string_to_sympy(text, allow_sets=False)

    @pytest.mark.parametrize(
        ("text", "expected"),
        [
            # unidecode: "[?]", which was reported as set notation
            ("2∙n", "2*n"),
            # unidecode: the letter "x"
            ("2×n", "2*n"),  # ruff:ignore[ambiguous-unicode-character-string]
            # unidecode: "--", i.e. 2+n
            ("2—n", "2-n"),
            # function application, which has no ASCII equivalent
            ("ln\u2061(n)", "log(n)"),
        ],
    )
    def test_unicode_operators(self, text: str, expected: str) -> None:
        assert psu.convert_string_to_sympy(
            text, self.VARIABLES
        ) == psu.convert_string_to_sympy(expected, self.VARIABLES)

    # Unknown to unidecode, plus-minus, superscript, and subscript characters
    @pytest.mark.parametrize("text", ["2⋆n", "2±n", "n²", "n₁"])
    def test_unsupported_characters(self, text: str) -> None:
        with pytest.raises(psu.HasInvalidSymbolError) as exc_info:
            psu.convert_string_to_sympy(text, self.VARIABLES)
        assert exc_info.value.symbol == text[1]

        result = psu.try_parse_string_as_sympy(text, self.VARIABLES)
        assert isinstance(result, psu.SympyParseFailure)
        assert f'invalid symbol "{text[1]}"' in result.error
        assert f"<pre>{text}\n ^" in result.error

    @pytest.mark.parametrize("a_sub", COMPLEX_CASES)
    def test_reserved_variables(self, a_sub: str) -> None:
        with pytest.raises(psu.HasConflictingVariableError):
            psu.convert_string_to_sympy(a_sub, ["i", "j"], allow_complex=True)

    def test_reserved_functions(self) -> None:
        with pytest.raises(psu.HasConflictingFunctionError):
            psu.convert_string_to_sympy("sin 1", custom_functions=["sin", "f"])

    @pytest.mark.parametrize("a_sub", NO_FLOATS_CASES)
    def test_no_floats(self, a_sub: str) -> None:
        with pytest.raises(psu.HasFloatError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("simplify_expression", [True, False])
    @pytest.mark.parametrize(
        ("a_sub", "expected_error", "expected_symbol"),
        [
            ("m*0", 'invalid symbol "m"', "m"),
            ("0*m", 'invalid symbol "m"', "m"),
            ("x + m - m", 'invalid symbol "m"', "m"),
            ("i - i", 'invalid symbol "i"', "i"),
            ("0*1.5", "floating-point number 1.5", None),
            ("1.5 - 1.5", "floating-point number 1.5", None),
        ],
    )
    def test_structural_errors_are_independent_of_simplification(
        self,
        a_sub: str,
        expected_error: str,
        expected_symbol: str | None,
        *,
        simplify_expression: bool,
    ) -> None:
        result = psu.try_parse_string_as_sympy(
            a_sub,
            ["x"],
            simplify_expression=simplify_expression,
        )

        assert isinstance(result, psu.SympyParseFailure)
        assert expected_error in result.error
        if expected_symbol is not None:
            assert (
                f"<pre>{psu.point_to_error(a_sub, psu.find_symbol_offset(a_sub, expected_symbol))}</pre>"
                in result.error
            )

    @pytest.mark.parametrize(
        ("a_sub", "simplify_expression", "expected"),
        [
            ("x*0", True, "0"),
            ("x-x", True, "0"),
            ("x*0", False, "x*0"),
            ("x-x", False, "-x + x"),
        ],
    )
    def test_valid_cancellations_preserve_simplification_setting(
        self, a_sub: str, *, simplify_expression: bool, expected: str
    ) -> None:
        result = psu.try_parse_string_as_sympy(
            a_sub,
            ["x"],
            simplify_expression=simplify_expression,
        )

        assert isinstance(result, psu.SympyParseSuccess)
        assert str(result.expr) == expected

    @pytest.mark.parametrize("a_sub", INVALID_EXPRESSION_CASES)
    def test_invalid_expression(self, a_sub: str) -> None:
        with pytest.raises(psu.HasInvalidExpressionError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("allow_sets", [False, True])
    def test_triple_asterisk_points_at_input(self, *, allow_sets: bool) -> None:
        result = psu.try_parse_string_as_sympy(
            "2 *** n", self.VARIABLES, allow_sets=allow_sets
        )
        assert isinstance(result, psu.SympyParseFailure)
        assert "invalid expression" in result.error
        assert "set" not in result.error
        assert "<pre>2 *** n\n  ^" in result.error

    # Normalization must not turn unicode or whitespace-separated signs into "**".
    @pytest.mark.parametrize(
        ("text", "offset"),
        [
            ("2×*n", 1),  # ruff:ignore[ambiguous-unicode-character-string]
            ("2*×n", 2),  # ruff:ignore[ambiguous-unicode-character-string]
            ("2××n", 2),  # ruff:ignore[ambiguous-unicode-character-string]
            ("2·•n", 2),
            ("2∙ *n", 1),
            ("2* ∙n", 3),
            ("2∙ ∙n", 3),
            ("2* *n", 1),
        ],
    )
    def test_ambiguous_multiplication(self, text: str, offset: int) -> None:
        with pytest.raises(psu.HasInvalidExpressionError) as exc_info:
            psu.convert_string_to_sympy(text, self.VARIABLES)
        assert exc_info.value.offset == offset

        result = psu.try_parse_string_as_sympy(text, self.VARIABLES)
        assert isinstance(result, psu.SympyParseFailure)
        assert "invalid expression" in result.error
        assert "set" not in result.error

    def test_ascii_power_is_still_valid(self) -> None:
        n = sympy.Symbol("n")
        assert psu.convert_string_to_sympy("2**n", self.VARIABLES) == 2**n

    @pytest.mark.parametrize("a_sub", INVALID_FUNCTION_CASES)
    def test_invalid_function(self, a_sub: str) -> None:
        with pytest.raises((psu.HasInvalidSymbolError, psu.HasInvalidFunctionError)):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("a_sub", INVALID_VARIABLE_CASES)
    def test_invalid_variable(self, a_sub: str) -> None:
        with pytest.raises(psu.HasInvalidSymbolError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("a_sub", FUNCTION_NOT_CALLED_CASES)
    def test_function_not_called(self, a_sub: str) -> None:
        with pytest.raises(psu.FunctionNameWithoutArgumentsError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("a_sub", INVALID_PARSE_CASES)
    def test_parse_error(self, a_sub: str) -> None:
        with pytest.raises(psu.HasParseError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    @pytest.mark.parametrize("a_sub", INVALID_ESCAPE_CASES)
    def test_escape_error(self, a_sub: str) -> None:
        with pytest.raises(psu.HasEscapeError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    def test_unicode_set_difference_rejected_when_sets_disabled(self) -> None:
        with pytest.raises(psu.HasInvalidSymbolError):
            psu.convert_string_to_sympy("{1} \u2216 {2}", allow_sets=False)

    def test_fullwidth_backslash_rejected_when_sets_enabled(self) -> None:
        with pytest.raises(psu.HasEscapeError):
            psu.convert_string_to_sympy("{1} \uff3c {2}", allow_sets=True)

    @pytest.mark.parametrize("a_sub", INVALID_COMMENT_CASES)
    def test_comment_error(self, a_sub: str) -> None:
        with pytest.raises(psu.HasCommentError):
            psu.convert_string_to_sympy(a_sub, self.VARIABLES)

    # Test formatting strings from validation

    @pytest.mark.parametrize(
        ("a_sub_list", "target_string", "with_vars"),
        [
            (NO_FLOATS_CASES, "floating-point number", ()),
            (INVALID_EXPRESSION_CASES, "invalid expression", ()),
            (INVALID_FUNCTION_CASES, "invalid", ()),
            (INVALID_VARIABLE_CASES, "invalid symbol", ()),
            (INVALID_PARSE_CASES, "syntax error", ()),
            (INVALID_ESCAPE_CASES, 'must not contain the character "\\"', ()),
            (INVALID_COMMENT_CASES, 'must not contain the character "#"', ()),
            # TODO: not handled
            # (COMPLEX_CASES, "must be expressed as integers", ("i",)),
        ],
    )
    def test_invalid_format(
        self, a_sub_list: list[str], target_string: str, with_vars: tuple[str]
    ) -> None:
        for a_sub in a_sub_list:
            format_error = psu.validate_string_as_sympy(
                a_sub,
                self.VARIABLES + with_vars,
                allow_complex=False,
                allow_trig_functions=True,
            )
            assert format_error is not None
            assert target_string in format_error

    @pytest.mark.parametrize("a_sub", IMPLICIT_COMPLEX_CASES)
    def test_implicit_complex_format_error_no_simplify(self, a_sub: str) -> None:
        """validate_string_as_sympy must return a format error for implicitly complex
        expressions like sqrt(-2) even with simplify_expression=False.
        """
        format_error = psu.validate_string_as_sympy(
            a_sub,
            self.VARIABLES,
            allow_complex=False,
            allow_trig_functions=True,
            simplify_expression=False,
        )
        assert format_error is not None
        assert "complex number" in format_error

    @pytest.mark.parametrize(
        "a_sub",
        [
            "sec(0)",
            "(16-9*(sec(0)^2))/3",
            "csc(1)",
            "sec(n)",
        ],
    )
    def test_trig_no_crash_with_no_simplify(self, a_sub: str) -> None:
        """Expressions with sec/csc must not crash sympy_check when
        simplify_expression=False. Regression test for a sympy bug where
        checking is_extended_real on unevaluated sec(0) raises AttributeError.
        """
        psu.convert_string_to_sympy(
            a_sub,
            self.VARIABLES,
            allow_complex=False,
            allow_trig_functions=True,
            simplify_expression=False,
        )

    @pytest.mark.parametrize(
        "text",
        [
            # invalid syntax
            "[1, 2",
            "1, 2]",
            "(1, 2",
            "1, 2)",
            "[1, 2, 3]",
            "(1, 2, 3]",
            "[1, 2, 3)",
            "(1, 2, 3)",
            "[1, 2}",
            "{1, 2]",
            # valid syntax, invalid nesting
            "(1, [2, 3])",
            "(1, [2, 3))",
            "(1, (2, 3])",
            "(1, (2, 3))",
            "(1, [2, 3]]",
            "(1, [2, 3)]",
            "(1, (2, 3]]",
            "(1, (2, 3)]",
            "[1, [2, 3])",
            "[1, [2, 3))",
            "[1, (2, 3])",
            "[1, (2, 3))",
            "[1, [2, 3]]",
            "[1, [2, 3)]",
            "[1, (2, 3]]",
            "[1, (2, 3)]",
            "[1, {2, 3}]",
            "[{2, 3}, 1]",
        ],
    )
    def test_sets_syntax_errors_are_rejected(self, text: str) -> None:
        out = psu.try_parse_string_as_sympy(text, None, allow_sets=True)
        assert isinstance(out, psu.SympyParseFailure)
        assert "syntax error" in out.error or "invalid expression" in out.error

    @pytest.mark.parametrize(
        ("caret_spec", "with_vars"),
        [
            # #14141: '#' after large integer — stringify_expr wraps it as Integer(1234567890),
            # shifting the '#' offset. Caret must still point at '#' in the original input.
            ("1234567890 !# abcdefghij", ()),
            # '#' at the very start of the expression
            ("!# x + 1", ()),
            # '#' after '^' which becomes '**' (offset shift from replacement)
            ("n^2 !# comment", ()),
            # #14141: '\\' at the start — previously misreported as generic "syntax error"
            # because stringify_expr raised TokenError before ast_check_str ran
            ("!\\n + 2", ()),
            # '\\' after a large integer
            ("1234567890 !\\", ()),
            # #14142: invalid symbol — previously showed an empty caret pointing at nothing
            # because point_to_error received ind=-1
            ("nl!ogn", ()),
            # Invalid symbol in the middle of a valid expression
            ("n + ab!c", ()),
            # bad uses of ambiguous set infix ops resolve to unknown symbols
            ("1!U2", ()),
            # Invalid symbol at the start
            ("xy!z * n", ()),
            # Invalid symbol after a valid symbol containing the same character
            ("ab + !a", ("ab",)),
            ("n^2 + !sin", ()),
        ],
    )
    def test_error_caret_output(
        self, caret_spec: str, with_vars: tuple[str, ...]
    ) -> None:
        """Regression tests for #14141 and #14142.

        Verifies that the caret visualization in error messages points at the
        correct character in the original input expression.
        """
        expr, expected_caret = _caret_template(caret_spec)
        error_msg = psu.validate_string_as_sympy(expr, self.VARIABLES + with_vars)
        assert error_msg is not None
        match = re.search(r"<pre>(.*?)</pre>", error_msg, re.DOTALL)
        assert match is not None
        assert match.group(1) == expected_caret

    @pytest.mark.parametrize(
        ("caret_spec", "variables", "options", "expected_error"),
        [
            ("{:!s i n:}", [], {"formula_editor": True}, 'mentions the function "sin"'),
            (
                "2\u03b1 + 3!\u03b1 + alpha_foo",
                ["alpha_foo"],
                {},
                'invalid symbol "alpha"',
            ),
            (
                "\u03b1+—2 !+-3",
                ["alpha"],
                {"formula_editor": True, "formula_editor_latex": r"\alpha+—2 \pm3"},
                'invalid symbol "±"',
            ),
            ("\u03b1\n  y\n !z", ["alpha", "y", "z"], {}, "has a syntax error."),
        ],
    )
    def test_symbolic_submission_caret_uses_raw_source_offset(
        self,
        caret_spec: str,
        variables: list[str],
        options: dict[str, Any],
        expected_error: str,
    ) -> None:
        submission, expected_caret = _caret_template(caret_spec)
        result = psu.try_parse_symbolic_submission(submission, variables, **options)
        assert isinstance(result, psu.SympyParseFailure)
        assert expected_error in result.error
        assert f"<pre>{expected_caret}</pre>" in result.error

    SET_TYPE_ERROR_CARET_TEMPLATES = (
        "{1, 2} !/ {2, 3}",
        "{1, 2} !U 3",
        "{1, 2} !+ 3",
        "{1, 2} !- 3",
        "1 !+ {2, 3}",
        "1 !- {2, 3}",
        "!factorial({})",
        "!sin({ {}, {} })",
        "!cos({a, b})",
        "!Integer({1, 2})",
        "!exp({2, 3})",
        "!Interval({}, 2)",
        "!Interval(1, {})",
        "!Interval(1)",
        "!Interval(1, 2, 3)",
        "!Union(1, 2)",
        "!Intersection(1, 2)",
        "!Intersection({}, 2)",
        "!Intersection( )",
        "!Complement(1, 2)",
        "!Complement({1})",
        "!Complement({1}, {2}, {3})",
        "1 !U 2",
        "1 !| 2",
        "1 !cup 2",
        "1 !∪ 2",  # ruff:ignore[ambiguous-unicode-character-string]
        "1 !& 2",
        "1 !cap 2",
        "1 !∩ 2",
        "10/2 !U 2/10",
        "10/2 !| 2/10",
        "{1, 2} !* {3, 4}",
        "x^2 !/ {1,2}",
        "x^2 !U {1,2}",
    )

    @pytest.mark.parametrize(
        "caret_spec",
        list(
            dict.fromkeys(
                list(SET_TYPE_ERROR_CARET_TEMPLATES)
                + [t.replace(" ", "") for t in SET_TYPE_ERROR_CARET_TEMPLATES]
            )
        ),
    )
    def test_sets_operation_type_error_caret_output(self, caret_spec: str) -> None:
        expr, expected_caret = _caret_template(caret_spec)
        error_msg = psu.validate_string_as_sympy(expr, None, allow_sets=True)
        assert error_msg is not None
        assert re.search(r"\b(set|arguments?|syntax)\b", error_msg) is not None, (
            f"error message is not descriptive: {error_msg}"
        )
        match = re.search(r"<pre>(.*?)</pre>", error_msg, re.DOTALL)
        assert match is not None, f"error message has no caret: {error_msg}"
        assert expected_caret == match.group(1)

    @pytest.mark.parametrize(
        "caret_spec",
        [
            "{1, 2} {1, 2}",  # implicit mult results in caret-less type error
            "{1, 2} !* {1, 2}",
            "{1, 2} !** 3",
            "{1, 2} !/ 3",
            "{1, 2} !/ {2}",
        ],
    )
    def test_sets_unsupported_product_features_are_rejected(
        self, caret_spec: str
    ) -> None:
        if "!" in caret_spec:
            expr, expected_caret = _caret_template(caret_spec)
        else:
            expr, expected_caret = caret_spec, None
        error_msg = psu.validate_string_as_sympy(expr, None, allow_sets=True)
        assert error_msg is not None
        assert re.search(r"\bset\b", error_msg, re.IGNORECASE), (
            f"error message is not descriptive: {error_msg}"
        )
        if expected_caret:
            match = re.search(r"<pre>(.*?)</pre>", error_msg, re.DOTALL)
            assert match is not None, f"error message has no caret: {error_msg}"
            assert expected_caret == match.group(1)

    @pytest.mark.parametrize(
        "caret_spec",
        [
            "x !+ Reals",
            "x !- Reals",
            "x !* Reals",
            "Reals !/ x",
            "Reals !^ 2",
            "!sin(Reals)",
            "!abs(Reals)",
            "!-Reals",
            "x + !-Reals",
        ],
    )
    def test_mixed_scalar_set_errors_are_independent_of_simplification(
        self, caret_spec: str
    ) -> None:
        expr, expected_caret = _caret_template(caret_spec)
        simplified_error = psu.validate_string_as_sympy(
            expr,
            ["x"],
            allow_sets=True,
        )
        unsimplified_error = psu.validate_string_as_sympy(
            expr,
            ["x"],
            allow_sets=True,
            simplify_expression=False,
        )

        assert unsimplified_error == simplified_error
        assert simplified_error is not None
        match = re.search(r"<pre>(.*?)</pre>", simplified_error, re.DOTALL)
        assert match is not None
        assert match.group(1) == expected_caret

    @pytest.mark.parametrize(
        ("submission", "expected_error"),
        [
            ("q\x0b", 'invalid symbol "q"'),
            ("n < 2\x0b", "invalid expression"),
        ],
    )
    def test_diagnostic_tokenization_preserves_original_error(
        self, submission: str, expected_error: str
    ) -> None:
        result = psu.try_parse_symbolic_submission(submission, self.VARIABLES)
        assert isinstance(result, psu.SympyParseFailure)
        assert expected_error in result.error

    @pytest.mark.parametrize(
        ("caret_spec", "expected_error"),
        [
            ("sin(n) + !sin", 'mentions the function "sin"'),
            ("12345 + (1 !< 2)", "invalid expression"),
            ("12345 + (1 +!)", "syntax error"),
        ],
    )
    def test_parser_errors_use_raw_source_locations(
        self, caret_spec: str, expected_error: str
    ) -> None:
        expr, expected_caret = _caret_template(caret_spec)
        result = psu.try_parse_string_as_sympy(expr, self.VARIABLES)
        assert isinstance(result, psu.SympyParseFailure)
        assert expected_error in result.error
        assert f"<pre>{expected_caret}</pre>" in result.error

    def test_invalid_function_with_simplify_false(self) -> None:
        """Test that invalid function calls are caught with simplify_expression=False.

        This is a regression test for https://github.com/PrairieLearn/PrairieLearn/issues/13084
        where using display-simplified-expression="false" would cause an unhandled exception
        when students submitted expressions like "m(0)" where "m" is not a valid function.
        """
        error_msg = psu.validate_string_as_sympy(
            "m(0)",
            ["x"],
            simplify_expression=False,
        )
        assert error_msg is not None
        assert 'invalid symbol "m"' in error_msg

    @pytest.mark.parametrize(
        ("caret_spec", "expected"),
        [
            ("!sin(n, n)", "to 'sin', expected 1."),
            ("!sin() + sinh(n)", "to 'sin', expected 1."),
            ("2 + 3*!cos(n, 1)", "to 'cos', expected 1."),
            ("!exp()", "to 'exp', expected 1."),
            # sympy.sqrt's second parameter is `evaluate`, so this was accepted as sqrt(n)
            ("!sqrt(n, n)", "to 'sqrt', expected 1."),
            ("!log(n, 2, 3)", "to 'log', expected 1 or 2."),
            ("!atan2(n)", "to 'atan2', expected 2."),
        ],
    )
    @pytest.mark.parametrize("simplify_expression", [True, False])
    def test_builtin_function_arity_error(
        self, caret_spec: str, expected: str, *, simplify_expression: bool
    ) -> None:
        expr, expected_caret = _caret_template(caret_spec)
        error_msg = psu.validate_string_as_sympy(
            expr, self.VARIABLES, simplify_expression=simplify_expression
        )
        assert error_msg is not None
        assert f"wrong number of arguments {expected}" in error_msg
        match = re.search(r"<pre>(.*?)</pre>", error_msg, re.DOTALL)
        assert match is not None
        assert match.group(1) == expected_caret

    @pytest.mark.parametrize("expr", ["log(n, 2)", "atan2(n, 1)", "max(n, 1, 2)"])
    def test_builtin_function_valid_arity(self, expr: str) -> None:
        assert psu.validate_string_as_sympy(expr, self.VARIABLES) is None


@pytest.mark.parametrize(
    ("input_str", "expected_output"),
    [("abba", "abba"), ("\u03bc0", "mu0"), ("\u03bb", "lambda")],
)
def test_greek_unicode_transform(input_str: str, expected_output: str) -> None:
    assert psu.greek_unicode_transform(input_str) == expected_output


@pytest.mark.parametrize(
    ("items_string", "expected_output"),
    [
        ("1, 2, a", ["1", "2", "a"]),
        (None, []),
    ],
)
def test_get_items_list(items_string: str | None, expected_output: list[str]) -> None:
    assert psu.get_items_list(items_string) == expected_output


def test_builtin_functions_distinguish_callables_and_operators() -> None:
    callable_functions = psu.get_builtin_functions(
        allow_sets=True, include_set_operators=False
    )
    set_operators = {"U", "cup", "cap", "∪", "∩"}  # ruff:ignore[ambiguous-unicode-character-string]

    assert {"Interval", "FiniteSet", "Union", "Intersection", "Complement"} <= (
        callable_functions
    )
    assert callable_functions.isdisjoint(set_operators)
    assert psu.get_builtin_callable_functions(allow_sets=True) == callable_functions
    assert "Integer" not in psu.get_builtin_functions(include_helpers=False)
    assert (
        psu.get_builtin_functions(allow_sets=True) == callable_functions | set_operators
    )


def test_symbolic_submission_mathjson_bypasses_text_parser() -> None:
    result = psu.try_parse_symbolic_submission(
        "not valid text",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps([
            "Add",
            ["Sin", "x"],
            ["InvisibleOperator", 2, "x"],
        ]),
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.sin(sympy.Symbol("x")) + 2 * sympy.Symbol("x")


def test_symbolic_submission_accepts_compute_engine_bare_log_boundary() -> None:
    result = psu.try_parse_symbolic_submission(
        "ln 8(x + 1)",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps([
            "InvisibleOperator",
            ["Ln", 8],
            ["Delimiter", ["Add", "x", 1]],
        ]),
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    x = sympy.Symbol("x")
    assert result.expr == sympy.log(8) * (x + 1)


def test_symbolic_submission_mathjson_symbols_bypass_name_lowering() -> None:
    result = psu.try_parse_symbolic_submission(
        "xy",
        ["x", "y"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps("xy"),
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert 'invalid symbol "xy"' in result.error


def test_symbolic_submission_mathjson_enforces_configuration() -> None:
    result = psu.try_parse_symbolic_submission(
        "sin(x)",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(["Sin", "x"]),
        allow_trig_functions=False,
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert 'invalid function "sin"' in result.error

    result = psu.try_parse_symbolic_submission(
        "RR",
        [],
        formula_editor=True,
        formula_editor_mathjson=json.dumps("RealNumbers"),
        allow_sets=False,
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "set notation" in result.error


def test_symbolic_submission_backfills_mathjson() -> None:
    result = psu.try_parse_symbolic_submission(
        "x + 1",
        ["x"],
        formula_editor=True,
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.mathjson is not None
    assert result.expr != ""
    assert json.loads(result.mathjson) == internal_mathjson.sympy_to_mathjson(
        result.expr
    )


def test_symbolic_submission_blank_mathjson_falls_back_to_text() -> None:
    result = psu.try_parse_symbolic_submission(
        "x + 1",
        ["x"],
        formula_editor=True,
        formula_editor_mathjson="   ",
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Symbol("x") + 1
    assert result.mathjson is not None


def test_mathlive_named_sets_replace_single_letter_sets() -> None:
    named_set = psu.try_parse_symbolic_submission("NN", [], allow_sets=True)
    ordinary_symbol = psu.try_parse_symbolic_submission("N", ["N"], allow_sets=True)

    assert isinstance(named_set, psu.SymbolicSubmissionParseSuccess)
    assert named_set.expr is sympy.S.Naturals0
    assert isinstance(ordinary_symbol, psu.SymbolicSubmissionParseSuccess)
    assert ordinary_symbol.expr == sympy.Symbol("N")


class TestValidateNamesForConflicts:
    """Tests for validate_names_for_conflicts()."""

    def test_no_conflicts(self) -> None:
        # Should not raise when there are no conflicts
        psu.validate_names_for_conflicts("test", ["x", "y"], ["f", "g"])

    @pytest.mark.parametrize("conflicting_name", ["e", "pi", "infty"])
    def test_variable_conflicts_with_constant(self, conflicting_name: str) -> None:
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts("test", [conflicting_name, "x"], [])

    def test_variable_conflicts_with_function(self) -> None:
        with pytest.raises(ValueError, match="sin"):
            psu.validate_names_for_conflicts("test", ["sin"], [])

    def test_custom_function_conflicts_with_builtin(self) -> None:
        with pytest.raises(ValueError, match="cos"):
            psu.validate_names_for_conflicts("test", [], ["cos"])

    def test_custom_complement_override_only_applies_to_functions(self) -> None:
        psu.validate_names_for_conflicts("test", [], ["Complement"], allow_sets=True)

        with pytest.raises(ValueError, match="Complement"):
            psu.validate_names_for_conflicts(
                "test", ["Complement"], [], allow_sets=True
            )

    @pytest.mark.parametrize("conflicting_name", ["NN", "ZZ", "QQ", "RR", "CC"])
    def test_mathlive_named_sets_conflict_when_sets_enabled(
        self, conflicting_name: str
    ) -> None:
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "test", [conflicting_name], [], allow_sets=True
            )

        psu.validate_names_for_conflicts(
            "test", [conflicting_name], [], allow_sets=False
        )

    @pytest.mark.parametrize("conflicting_name", ["i", "j"])
    def test_complex_constants_only_conflict_when_enabled(
        self, conflicting_name: str
    ) -> None:
        psu.validate_names_for_conflicts(
            "test", [conflicting_name], [], allow_complex=False
        )
        psu.validate_names_for_conflicts(
            "test", [], [conflicting_name], allow_complex=False
        )

        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "test", [conflicting_name], [], allow_complex=True
            )
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "test", [], [conflicting_name], allow_complex=True
            )

    @pytest.mark.parametrize("conflicting_name", ["U", "cap", "cup"])
    def test_sets_notation_only_conflict_when_enabled(
        self, conflicting_name: str
    ) -> None:
        psu.validate_names_for_conflicts(
            "test", [conflicting_name], [], allow_sets=False
        )
        psu.validate_names_for_conflicts(
            "test", [], [conflicting_name], allow_sets=False
        )

        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "test", [conflicting_name], [], allow_sets=True
            )
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "test", [], [conflicting_name], allow_sets=True
            )

    @pytest.mark.parametrize("conflicting_name", ["sin", "cos", "tan"])
    def test_trig_functions_only_conflict_when_enabled(
        self, conflicting_name: str
    ) -> None:
        psu.validate_names_for_conflicts(
            "test", [conflicting_name], [], allow_trig_functions=False
        )
        psu.validate_names_for_conflicts(
            "test", [], [conflicting_name], allow_trig_functions=False
        )

        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts("test", [conflicting_name], [])
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts("test", [], [conflicting_name])

    _SET_OPERATORS = "U", "cup", "cap", "∪", "∩"  # ruff:ignore[ambiguous-unicode-character-string]

    @pytest.mark.parametrize("conflicting_name", _SET_OPERATORS)
    def test_sets_notation_alias_conflicts_with_variables(
        self, conflicting_name: str
    ) -> None:
        with pytest.raises(psu.HasConflictingVariableError):
            psu.convert_string_to_sympy(
                "0", [conflicting_name], allow_sets=True, custom_functions=[]
            )

    @pytest.mark.parametrize("conflicting_name", _SET_OPERATORS)
    def test_sets_notation_alias_conflicts_with_custom_functions(
        self, conflicting_name: str
    ) -> None:
        with pytest.raises(psu.HasConflictingFunctionError):
            psu.convert_string_to_sympy(
                "0", [], allow_sets=True, custom_functions=[conflicting_name]
            )

    _MANGLED_SET_OPERATORS = tuple(
        f"{op}{num}" for op in _SET_OPERATORS for num in (*range(11), 765, 173209)
    )

    @pytest.mark.parametrize("conflicting_name", _MANGLED_SET_OPERATORS)
    def test_sets_mangled_notation_conflicts_with_variables(
        self, conflicting_name: str
    ) -> None:
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "0", [conflicting_name], allow_sets=True, custom_functions=[]
            )

    @pytest.mark.parametrize("conflicting_name", _MANGLED_SET_OPERATORS)
    def test_sets_mangled_notation_conflicts_with_custom_functions(
        self, conflicting_name: str
    ) -> None:
        with pytest.raises(ValueError, match=conflicting_name):
            psu.validate_names_for_conflicts(
                "0",
                [],
                allow_sets=True,
                custom_functions=[conflicting_name],
            )


class TestValidateStringConfigurationErrors:
    """Tests for configuration error messages in validate_string_as_sympy()."""

    def test_conflicting_variable_error_message(self) -> None:
        error_msg = psu.validate_string_as_sympy("x + 1", ["pi", "x"])
        assert error_msg is not None
        assert "conflicts with a built-in constant" in error_msg

    def test_conflicting_function_error_message(self) -> None:
        error_msg = psu.validate_string_as_sympy(
            "x + 1", ["x"], custom_functions=["sin"]
        )
        assert error_msg is not None
        assert "conflicts with a built-in function" in error_msg
