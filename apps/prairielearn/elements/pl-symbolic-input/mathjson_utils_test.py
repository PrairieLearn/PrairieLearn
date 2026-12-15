import json

import pytest
import sympy
from mathjson_utils import (
    MathJsonParseError,
    MathJsonStudentError,
    raw_mathjson_to_sympy_expr,
    sympy_expr_to_raw_mathjson,
)
from sympy.core.symbol import Str


def test_parentheses_after_bare_log_preserve_multiplication() -> None:
    # Regression: ordinary grouping was treated as a call to Delimiter.
    raw = json.dumps([
        "Divide",
        [
            "InvisibleOperator",
            ["Ln", 4],
            ["Delimiter", ["Add", ["InvisibleOperator", 2, "x"], 3]],
        ],
        ["Ln", 4],
    ])
    assert raw_mathjson_to_sympy_expr(raw, allow_sets=True) == 2 * sympy.Symbol("x") + 3


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("-1.25e-2", sympy.Float("-1.25e-2")),
        ("0.(09)", sympy.Rational(1, 11)),
        ("-1.2(3)e+2", sympy.Rational(-370, 3)),
        ("NaN", sympy.nan),
        ("+Infinity", sympy.oo),
        ("-oo", -sympy.oo),
    ],
)
def test_number_literals_decode_even_when_simplification_is_disabled(
    value: str, expected: sympy.Basic
) -> None:
    for literal in (value, {"num": value}):
        assert (
            raw_mathjson_to_sympy_expr(json.dumps(literal), simplify_expression=False)
            == expected
        )


def test_whitespace_distinguishes_numbers_from_text() -> None:
    raw = json.dumps({"num": " \t12\u00a0.5\n"})
    assert raw_mathjson_to_sympy_expr(raw) == sympy.Float("12.5")
    assert raw_mathjson_to_sympy_expr('" 12.5 "') == Str(" 12.5 ")


def test_failed_conversion_restores_sympy_evaluation() -> None:
    with pytest.raises(MathJsonStudentError, match="numeric expression"):
        raw_mathjson_to_sympy_expr(
            '["Add", "x", {"str": "x"}]', simplify_expression=False
        )

    x = sympy.Symbol("x")
    assert x + x == 2 * x


@pytest.mark.parametrize(
    ("expr", "expected_mathjson"),
    [
        (sympy.Interval.Lopen(1, 2), ["Interval", ["Open", 1], 2]),
        (sympy.Interval.Ropen(1, 2), ["Interval", 1, ["Open", 2]]),
        (
            sympy.Derivative(sympy.Symbol("x") ** 2, (sympy.Symbol("x"), 2)),
            ["D", ["Power", "x", 2], "x", "x"],
        ),
        (
            sympy.Integral(sympy.Symbol("x"), (sympy.Symbol("x"), 0, 1)),
            ["Integrate", "x", ["Tuple", "x", 0, 1]],
        ),
        (
            sympy.Complement(sympy.Interval(0, 1), sympy.FiniteSet(sympy.Symbol("x"))),
            ["SetMinus", ["Interval", 0, 1], ["Set", "x"]],
        ),
    ],
)
def test_round_trips_structured_sympy_expressions(
    expr: sympy.Basic,
    expected_mathjson: object,
) -> None:
    raw = sympy_expr_to_raw_mathjson(expr)

    assert json.loads(raw) == expected_mathjson
    assert raw_mathjson_to_sympy_expr(raw) == expr


@pytest.mark.parametrize("head", ["D", "Integrate"])
def test_calculus_preserves_unsimplified_body(head: str) -> None:
    x = sympy.Symbol("x")
    body = sympy.Add(x, x, evaluate=False)
    expected = (
        sympy.Derivative(body, (x, 2)) if head == "D" else sympy.Integral(body, x)
    )

    assert (
        raw_mathjson_to_sympy_expr(
            sympy_expr_to_raw_mathjson(expected), simplify_expression=False
        )
        == expected
    )


def test_chained_relation_compares_adjacent_operands() -> None:
    x = sympy.Symbol("x")
    assert raw_mathjson_to_sympy_expr('["Less", 1, "x", 3]') == sympy.And(
        sympy.StrictLessThan(1, x), sympy.StrictLessThan(x, 3)
    )


def test_nested_parse_errors_preserve_order_and_decode_error_codes() -> None:
    raw = json.dumps([
        "Sequence",
        [
            "InvisibleOperator",
            "x",
            [
                "Error",
                {"str": "unexpected-command"},
                ["LatexString", {"str": "\\left"}],
            ],
        ],
        [
            "Error",
            ["ErrorCode", {"str": "unexpected-token"}, {"str": "@"}],
            ["LatexString", {"str": "@"}],
        ],
    ])

    with pytest.raises(MathJsonParseError) as exc_info:
        raw_mathjson_to_sympy_expr(raw)
    assert str(exc_info.value) == (
        r"Formula editor parse errors: unexpected-command: \left; unexpected-token: @"
    )


@pytest.mark.parametrize(
    "mathjson",
    [[], [1, "x"], {"dict": {"x": 1}}, ["Apply"], ["Divide", "x"], ["Symbol", "'x'"]],
)
def test_rejects_malformed_or_unsupported_input(mathjson: object) -> None:
    with pytest.raises(MathJsonStudentError):
        raw_mathjson_to_sympy_expr(json.dumps(mathjson))


@pytest.mark.parametrize("head", ["Max", "Min"])
def test_legacy_apply_preserves_builtin_extrema(head: str) -> None:
    raw = json.dumps(["Apply", head, "x", 1])
    expr = raw_mathjson_to_sympy_expr(raw, simplify_expression=False)
    assert expr.func is getattr(sympy, head)


def test_nested_rational_preserves_unsimplified_operands() -> None:
    # Regression: SymPy's Rational reduces its arguments even with evaluation off.
    raw = '["Rational", ["Rational", 2, 4], 3]'
    assert str(raw_mathjson_to_sympy_expr(raw, simplify_expression=False)) == "(2/4)/3"
    assert raw_mathjson_to_sympy_expr(raw) == sympy.Rational(1, 6)


@pytest.mark.parametrize("head", ["SetMinus", "Subtract"])
def test_set_difference_respects_simplification(head: str) -> None:
    raw = json.dumps([head, ["Set", "x"], ["Set", "x"]])
    operand = sympy.FiniteSet(sympy.Symbol("x"))
    assert raw_mathjson_to_sympy_expr(
        raw, allow_sets=True, simplify_expression=False
    ) == sympy.Complement(operand, operand, evaluate=False)
    assert raw_mathjson_to_sympy_expr(raw, allow_sets=True) == sympy.S.EmptySet


def test_set_difference_rejects_scalar_operands() -> None:
    with pytest.raises(MathJsonStudentError, match="Expected a set expression"):
        raw_mathjson_to_sympy_expr('["SetMinus", 1, 2]', allow_sets=True)
