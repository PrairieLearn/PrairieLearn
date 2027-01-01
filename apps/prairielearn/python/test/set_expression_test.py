import json
import re
from typing import Any

import prairielearn.sympy_utils as psu
import pytest
import sympy
from prairielearn.internal.sympy import mathjson as internal_mathjson


def _caret_template(template: str) -> tuple[str, str]:
    match template.split("!", maxsplit=2):
        case [left, right]:
            expression = left + right
            return expression, psu.point_to_error(expression, len(left))
        case _:
            raise pytest.UsageError("caret template must have exactly one marker")


def parse_success(
    submission: str,
    variables: list[str] | None = None,
    *,
    syntax: psu.SetSyntax = psu.SetSyntax.INTERVAL,
) -> psu.SetParseSuccess:
    result = psu.try_parse_set_submission(submission, variables or [], syntax=syntax)
    assert isinstance(result, psu.SetParseSuccess)
    return result


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("{}", sympy.S.EmptySet),
        ("{1, 2, x + 1}", sympy.FiniteSet(1, 2, sympy.Symbol("x") + 1)),
        ("[0, 1)", sympy.Interval.Ropen(0, 1)),
        ("(0, 1)", sympy.Interval.open(0, 1)),
        (
            "[0, 1] U (2, 3)",
            sympy.Union(sympy.Interval(0, 1), sympy.Interval.open(2, 3)),
        ),
        (
            "[0, 1] cup (2, 3)",
            sympy.Union(sympy.Interval(0, 1), sympy.Interval.open(2, 3)),
        ),
        (
            "[0, 1] ∪ (2, 3)",  # ruff:ignore[ambiguous-unicode-character-string]
            sympy.Union(sympy.Interval(0, 1), sympy.Interval.open(2, 3)),
        ),
        (
            "[0, 1] | (2, 3)",
            sympy.Union(sympy.Interval(0, 1), sympy.Interval.open(2, 3)),
        ),
        (
            "[0, 1] + (2, 3)",
            sympy.Union(sympy.Interval(0, 1), sympy.Interval.open(2, 3)),
        ),
        ("RR cap QQ", sympy.Intersection(sympy.S.Reals, sympy.S.Rationals)),
        ("RR ∩ QQ", sympy.Intersection(sympy.S.Reals, sympy.S.Rationals)),
        ("RR & QQ", sympy.Intersection(sympy.S.Reals, sympy.S.Rationals)),
        ("RR - QQ", sympy.Complement(sympy.S.Reals, sympy.S.Rationals)),
        ("{{1}, {2}}", sympy.FiniteSet(sympy.FiniteSet(1), sympy.FiniteSet(2))),
    ],
)
def test_set_syntax(submission: str, expected: sympy.Set) -> None:
    result = parse_success(submission, ["x"])
    assert result.expr.doit(deep=True) == expected
    assert psu.json_to_sympy(result.json, allow_sets=True).doit(deep=True) == expected


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("RR", sympy.S.Reals),
        ("QQ", sympy.S.Rationals),
        ("ZZ", sympy.S.Integers),
        ("NN", sympy.S.Naturals0),
        ("CC", sympy.S.Complexes),
    ],
)
def test_named_sets(submission: str, expected: sympy.Set) -> None:
    result = parse_success(submission)
    assert result.expr is expected
    assert psu.json_to_sympy(result.json, allow_sets=True) is expected


def test_named_sets_round_trip_through_json_deserialization() -> None:
    stored = psu.SympyJson(
        _type="sympy",
        _value="Union(Reals, Rationals)",
        _variables=[],
    )
    assert psu.json_to_sympy(stored, allow_sets=True) == sympy.S.Reals


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("RealNumbers", sympy.S.Reals),
        ("RationalNumbers", sympy.S.Rationals),
        ("Integers", sympy.S.Integers),
        ("NonNegativeIntegers", sympy.S.Naturals0),
        ("ComplexNumbers", sympy.S.Complexes),
        (
            ["SetMinus", "RealNumbers", ["Set", {"num": "0"}]],
            sympy.Complement(sympy.S.Reals, sympy.FiniteSet(0)),
        ),
        (
            ["Add", "RealNumbers", "RationalNumbers"],
            sympy.S.Reals,
        ),
        (
            ["Interval", 0, ["Open", 1]],
            sympy.Interval.Ropen(0, 1),
        ),
    ],
)
def test_mathjson_bypasses_text_parser(
    value: internal_mathjson.MathJsonExpression, expected: sympy.Set
) -> None:
    result = psu.try_parse_set_submission(
        "not valid text",
        [],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(value),
        syntax=psu.SetSyntax.INTERVAL,
    )

    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr.doit(deep=True) == expected


@pytest.mark.parametrize(
    ("submission", "value", "allowed"),
    [
        ("s i n ^2(x)", ["Set", ["Power", ["Sin", "x"], 2]], True),
        ("s i n ^-1(x)", ["Set", ["Power", ["Sin", "x"], -1]], True),
        ("s i n ^-2(x)", ["Set", ["Power", ["Sin", "x"], -2]], False),
        ("l n ^2(x)", ["Set", ["Power", ["Ln", "x"], 2]], False),
    ],
)
def test_mathjson_function_power_syntax(
    submission: str, value: list[Any], *, allowed: bool
) -> None:
    result = psu.try_parse_set_submission(
        submission,
        ["x"],
        formula_editor=True,
        formula_editor_mathjson=json.dumps(value),
    )

    if allowed:
        assert isinstance(result, psu.SetParseSuccess)
        expected = (
            sympy.FiniteSet(sympy.asin(sympy.Symbol("x")))
            if "^-1" in submission
            else sympy.FiniteSet(sympy.sin(sympy.Symbol("x")) ** 2)
        )
        assert result.expr == expected
    else:
        assert isinstance(result, psu.SetParseFailure)


def test_mathjson_tuple_uses_configured_set_syntax() -> None:
    result = psu.try_parse_set_submission(
        "not valid text",
        [],
        formula_editor=True,
        formula_editor_mathjson=json.dumps([
            "Set",
            ["Delimiter", ["Sequence", 1, 2], {"str": "'(,)'"}],
        ]),
    )

    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr == sympy.FiniteSet(sympy.Tuple(1, 2))


def test_mathjson_rejects_malformed_nonempty_payload() -> None:
    result = psu.try_parse_set_submission(
        "RR",
        [],
        formula_editor=True,
        formula_editor_mathjson="{",
    )

    assert isinstance(result, psu.SetParseFailure)


def test_supported_mathjson_round_trip() -> None:
    value = sympy.Union(sympy.Interval.Ropen(0, 1), sympy.S.Naturals0, evaluate=False)
    raw = internal_mathjson.sympy_to_raw_mathjson(value)
    result = psu.try_parse_set_submission(
        "not valid text",
        [],
        formula_editor=True,
        formula_editor_mathjson=raw,
        syntax=psu.SetSyntax.INTERVAL,
    )

    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr == value
    assert json.loads(result.mathjson or "null") == json.loads(raw)


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        (
            "{(1, 2), (x + 1, sin(y), pi)}",
            sympy.FiniteSet(
                sympy.Tuple(1, 2),
                sympy.Tuple(
                    sympy.Symbol("x") + 1,
                    sympy.sin(sympy.Symbol("y")),
                    sympy.pi,
                ),
            ),
        ),
        (
            "{(1, 2)} U {(3, 4)}",
            sympy.FiniteSet(sympy.Tuple(1, 2), sympy.Tuple(3, 4)),
        ),
        (
            "{{(1, 2)}, {(3, 4)}}",
            sympy.FiniteSet(
                sympy.FiniteSet(sympy.Tuple(1, 2)),
                sympy.FiniteSet(sympy.Tuple(3, 4)),
            ),
        ),
    ],
)
def test_tuple_syntax_is_default(submission: str, expected: sympy.Set) -> None:
    result = psu.try_parse_set_submission(submission, ["x", "y"])

    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr.doit(deep=True) == expected
    assert psu.json_to_sympy(result.json, allow_sets=True).doit(deep=True) == expected


@pytest.mark.parametrize("submission", ["[0, 1]", "[0, 1)", "(0, 1]"])
def test_tuple_syntax_rejects_intervals(submission: str) -> None:
    result = psu.try_parse_set_submission(submission, [])

    assert isinstance(result, psu.SetParseFailure)
    assert "Interval notation is not allowed" in result.error


@pytest.mark.parametrize("submission", ["(1, 2)", "{()}", "{(1,)}"])
def test_tuple_syntax_requires_a_set_of_two_or_more_coordinates(
    submission: str,
) -> None:
    result = psu.try_parse_set_submission(submission, [])

    assert isinstance(result, psu.SetParseFailure)


def test_interval_syntax_rejects_tuple_arity() -> None:
    result = psu.try_parse_set_submission(
        "{(1, 2, 3)}", [], syntax=psu.SetSyntax.INTERVAL
    )

    assert isinstance(result, psu.SetParseFailure)
    assert "exactly two endpoints" in result.error


@pytest.mark.parametrize("name", ["RR", "QQ", "ZZ", "NN", "CC"])
def test_named_sets_are_reserved(name: str) -> None:
    with pytest.raises(ValueError, match="Named sets cannot be used as variable names"):
        psu.validate_set_names([name], [])
    with pytest.raises(
        ValueError, match="Named sets cannot be used as custom function names"
    ):
        psu.validate_set_names([], [name])


@pytest.mark.parametrize("name", ["R", "Q", "Z", "N", "C"])
def test_single_letter_set_names_are_ordinary_variables(name: str) -> None:
    psu.validate_set_names([name], [])
    result = parse_success(f"{{{name}}}", [name])
    assert result.expr == sympy.FiniteSet(sympy.Symbol(name))


@pytest.mark.parametrize("name", ["RRfoo", "NN2", "CC_x"])
def test_named_set_tokens_do_not_capture_variable_prefixes(name: str) -> None:
    result = parse_success(f"{{{name}}}", [name])
    assert result.expr == sympy.FiniteSet(sympy.Symbol(name))


@pytest.mark.parametrize("name", ["U", "cup", "cap"])
def test_set_operator_names_are_reserved(name: str) -> None:
    with pytest.raises(ValueError, match="Set operators cannot be used"):
        psu.validate_set_names([name], [])


@pytest.mark.parametrize(
    "submission",
    [
        "x + 1",
        "Interval(0, 1)",
        "FiniteSet(1, 2)",
        "Reals",
        "RR.foo",
    ],
)
def test_rejects_non_set_and_constructor_syntax(submission: str) -> None:
    result = psu.try_parse_set_submission(submission, ["x"])
    assert isinstance(result, psu.SetParseFailure)


@pytest.mark.parametrize(
    "caret_template",
    [
        "{1, 2!",
        "{1,!, 2}",
        "[0 1!)",
        "[0,!]",
        "[0, 1!",
        "[0, 1!}",
        "!U RR",
        "RR U!",
        "{x^2} U !U QQ",
        "RR !* QQ",
        "(RR U QQ!",
        "RR U QQ!)",
    ],
)
def test_syntax_error_caret_output(caret_template: str) -> None:
    submission, expected_caret = _caret_template(caret_template)
    result = psu.try_parse_set_submission(submission, [], syntax=psu.SetSyntax.INTERVAL)
    assert isinstance(result, psu.SetParseFailure)
    match = re.search(r"<code>(.*?)</code>", result.error, re.DOTALL)
    assert match is not None
    assert match.group(1) == expected_caret


def test_scalar_members_use_symbolic_parser_configuration() -> None:
    result = psu.try_parse_set_submission(
        "{f(x), sin(x), i}",
        ["x"],
        allow_complex=True,
        custom_functions=["f"],
    )
    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr == sympy.FiniteSet(
        sympy.Function("f")("x"), sympy.sin(sympy.Symbol("x")), sympy.I
    )


@pytest.mark.parametrize(
    ("scalar", "options"),
    [
        ("f(x)", {"custom_functions": ["f"]}),
        ("i", {"allow_complex": True}),
        ("sqrt(x^2)", {"assumptions": {"x": {"positive": True}}}),
        ("x + x", {"simplify_expression": False}),
    ],
)
def test_scalar_members_match_standalone_parsing(
    scalar: str, options: dict[str, Any]
) -> None:
    scalar_result = psu.try_parse_string_as_sympy(scalar, ["x"], **options)
    set_result = psu.try_parse_set_submission(f"{{{scalar}}}", ["x"], **options)

    assert isinstance(scalar_result, psu.SympyParseSuccess)
    assert isinstance(set_result, psu.SetParseSuccess)
    assert set_result.expr == sympy.FiniteSet(scalar_result.expr, evaluate=False)


def test_scalar_members_reject_disabled_trig_functions() -> None:
    result = psu.try_parse_set_submission("{sin(x)}", ["x"], allow_trig_functions=False)

    assert isinstance(result, psu.SetParseFailure)
    assert 'invalid function "sin"' in result.error


@pytest.mark.parametrize(
    ("caret_template", "formula_editor"),
    [
        ("{1, !z}", False),
        ("{1, !\u03b1}", False),
        ("{1, !f(x)}", False),
        ("{1, !sin()}", False),
        ("{1, s i n ( !z )}", True),
    ],
)
def test_scalar_errors_keep_original_source_offsets(
    caret_template: str, *, formula_editor: bool
) -> None:
    submission, expected_caret = _caret_template(caret_template)
    result = psu.try_parse_set_submission(
        submission, ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SetParseFailure)
    match = re.search(r"<pre>(.*?)</pre>", result.error, re.DOTALL)
    assert match is not None
    assert match.group(1) == expected_caret


def test_scalar_members_accept_unparenthesized_product_calls() -> None:
    result = psu.try_parse_set_submission(
        "{f 2 x y, sin cos x, sin^3 x}",
        ["x", "y"],
        custom_functions=["f"],
    )
    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr == sympy.FiniteSet(
        sympy.Function("f")(2 * sympy.Symbol("x") * sympy.Symbol("y")),
        sympy.sin(sympy.cos(sympy.Symbol("x"))),
        sympy.sin(sympy.Symbol("x")) ** 3,
    )


def test_formula_editor_normalization_preserves_set_syntax() -> None:
    result = psu.try_parse_set_submission(
        "[0, 1] U (2, 3)",
        [],
        formula_editor=True,
        syntax=psu.SetSyntax.INTERVAL,
    )
    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr.doit(deep=True) == sympy.Union(
        sympy.Interval(0, 1), sympy.Interval.open(2, 3)
    )


def test_formula_editor_normalization_preserves_scalar_spans() -> None:
    result = psu.try_parse_set_submission(
        "{s i n ( x )}",
        ["x"],
        formula_editor=True,
    )
    assert isinstance(result, psu.SetParseSuccess)
    assert result.expr == sympy.FiniteSet(sympy.sin(sympy.Symbol("x")))


@pytest.mark.parametrize(
    "value",
    [
        sympy.Range(5),
        sympy.ConditionSet(sympy.Symbol("x"), sympy.Symbol("x") > 0),
        sympy.ImageSet(
            sympy.Lambda(sympy.Symbol("x"), sympy.Symbol("x") + 1), sympy.S.Integers
        ),
        sympy.ProductSet(sympy.S.Integers, sympy.S.Integers),
        sympy.S.UniversalSet,
    ],
)
def test_rejects_unrepresentable_correct_answer_classes(value: sympy.Set) -> None:
    assert not psu.is_representable_set(value, syntax=psu.SetSyntax.INTERVAL)


def test_accepts_representable_correct_answer_classes() -> None:
    value = sympy.Union(
        sympy.Interval(0, 1),
        sympy.Complement(sympy.S.Reals, sympy.FiniteSet(2), evaluate=False),
        evaluate=False,
    )
    assert psu.is_representable_set(value, syntax=psu.SetSyntax.INTERVAL)


def test_representable_sets_follow_syntax() -> None:
    point_set = sympy.FiniteSet(sympy.Tuple(1, 2))
    interval = sympy.Interval(0, 1)

    assert psu.is_representable_set(point_set)
    assert not psu.is_representable_set(point_set, syntax=psu.SetSyntax.INTERVAL)
    assert not psu.is_representable_set(interval)
    assert psu.is_representable_set(interval, syntax=psu.SetSyntax.INTERVAL)
