import string
from types import MappingProxyType

import prairielearn.sympy_utils as psu
import pytest
import sympy
from prairielearn.internal.sympy import constants, parser
from prairielearn.internal.sympy import source as symbolic_source


def test_unevaluated_real_subexpression_ignores_false_complex_assumption(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_is_disallowed_complex = parser._is_disallowed_complex

    def is_disallowed_complex(item: sympy.Basic) -> bool:
        # SymPy can intermittently report this unevaluated product as non-real.
        if isinstance(item, sympy.Mul) and item.args == (
            sympy.Integer(1),
            sympy.Integer(0),
        ):
            return True
        return original_is_disallowed_complex(item)

    monkeypatch.setattr(parser, "_is_disallowed_complex", is_disallowed_complex)

    result = psu.try_parse_symbolic_submission(
        "(x-0)/6", ["x"], simplify_expression=False
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert isinstance(result.json, dict)
    assert result.json["_value"] == "(x - 1*0)/6"


def test_parse_does_not_evaluate_unsimplified_json_during_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def factorial_without_integer_evaluation(value: sympy.Expr) -> sympy.Expr:
        if isinstance(value, sympy.Integer):
            raise TypeError("factorial argument was evaluated")
        return sympy.factorial(value)

    functions = dict(constants.functions)
    functions["factorial"] = factorial_without_integer_evaluation
    monkeypatch.setattr(constants, "functions", MappingProxyType(functions))

    result = psu.try_parse_symbolic_submission(
        "factorial(10^7)", [], allow_complex=True, simplify_expression=False
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert isinstance(result.json, dict)


def _normalize_submission(
    text: str,
    *,
    formula_editor: bool = False,
    allow_sets: bool = False,
) -> symbolic_source.MappedText:
    return symbolic_source.normalize_source(
        text,
        allow_complex=False,
        allow_sets=allow_sets,
        interpret_absolute_values=True,
        formula_editor=formula_editor,
        variables=["alpha", "x", "y", "j"],
    )


def _format_absolute_values(submission: str, *, allow_sets: bool = False) -> str:
    source = symbolic_source.MappedText.from_raw_text(submission)
    return symbolic_source._convert_absolute_values_source(
        source, allow_sets=allow_sets
    ).text()


def _format_formula_editor_submission(
    submission: str,
    variables: list[str],
    custom_functions: list[str],
    *,
    allow_trig: bool,
    allow_sets: bool = False,
) -> str:
    source = symbolic_source._normalize_unicode_source(
        symbolic_source.MappedText.from_raw_text(submission), formula_editor=True
    )
    return symbolic_source._format_formula_editor_source(
        source,
        variables,
        custom_functions,
        allow_trig_functions=allow_trig,
        allow_sets=allow_sets,
    ).text()


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("|x|", "abs(x)"),
        ("||x|+y|", "abs(abs(x)+y)"),
        ("|a| + |b|", "abs(a) + abs(b)"),
        ("|||x|||", "abs(abs(abs(x)))"),
        ("x+y", "x+y"),
        ("|x+2|", "abs(x+2)"),
        ("|-x+2|", "abs(-x+2)"),
        ("|x!|", "abs(x!)"),
        ("|+4|", "abs(+4)"),
        ("|x + |y||", "abs(x + abs(y))"),
        ("|x+|-x+1+2+3+4||", "abs(x+abs(-x+1+2+3+4))"),
        ("|x+|x+1+2+3+4 ||", "abs(x+abs(x+1+2+3+4 ))"),
        ("|a|+||b|+c|", "abs(a)+abs(abs(b)+c)"),
        ("y*|x| + |(|z|+1)|", "y*abs(x) + abs((abs(z)+1))"),
        ("|x|||y||", "abs(x)abs(abs(y))"),
        ("", ""),
    ],
)
def test_format_absolute_values(submission: str, expected: str) -> None:
    assert _format_absolute_values(submission) == expected


def test_mismatched_absolute_values_echo_raw_submission() -> None:
    submission = "{:|s i n x * 2:}"
    result = psu.try_parse_symbolic_submission(submission, ["x"], formula_editor=True)
    assert isinstance(result, psu.SympyParseFailure)
    assert "mismatched or ambiguous" in result.error
    assert f"<code>{submission}</code>" in result.error


def test_format_absolute_values_long_input() -> None:
    out = _format_absolute_values("|x|" * 5000 + "|x+" * 2000 + "y" + "|" * 2000)
    assert out == "abs(x)" * 5000 + "abs(x+" * 2000 + "y" + ")" * 2000


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("{1} | {2}", "{1} | {2}"),
        ("{1, 2} | {3}", "{1, 2} | {3}"),
        ("[1, 2] | [3, 4]", "[1, 2] | [3, 4]"),
        ("|x| | {1}", "abs(x) | {1}"),
        ("[0,1] | (2,3) | [4,5]", "[0,1] | (2,3) | [4,5]"),
        ("(0,1) | (2,3)", "(0,1) | (2,3)"),
        ("{1} | (2,3) | [4,5]", "{1} | (2,3) | [4,5]"),
        ("(0,|x|) | |y,z|", "(0,abs(x)) | |y,z|"),
        ("|1,|x||", "|1,abs(x)|"),
    ],
)
def test_format_absolute_values_preserves_set_union(
    submission: str, expected: str
) -> None:
    assert _format_absolute_values(submission, allow_sets=True) == expected


@pytest.mark.parametrize(
    ("submission", "allow_trig", "variables", "custom_functions", "expected"),
    [
        ("Α", False, ["Α"], [], " Alpha "),  # ruff:ignore[ambiguous-unicode-character-string]
        ("ΑΑ0Α0ΑΑ", False, ["Α", "Α0"], [], " Alpha  Alpha0 Alpha0 Alpha  Alpha "),  # ruff:ignore[ambiguous-unicode-character-string]
        (
            "t h e t a s i n t h e t a c o s t h e t a",
            True,
            ["theta"],
            [],
            "theta sin theta cos theta",
        ),
        (
            "a b a b l a b l a b l a a b l a",
            False,
            ["bla", "abla", "ab"],
            [],
            "ab abla bla bla abla",
        ),
        ("a b a b", False, ["ab", "aba"], [], "aba b"),
        ("a b c a b d", False, ["ab", "abc"], [], "abc ab d"),
        (
            "a b " * 1000,
            False,
            ["ab", *list(string.ascii_lowercase)[2:]],
            [],
            "ab " * 1000,
        ),
        ("s i n ( x )", True, ["x"], [], "sin ( x )"),
        ("s i n h ( s i n x )", True, ["x"], [], "sinh ( sin x )"),
        ("s i n ( x )", False, ["x"], [], "s i n ( x )"),
        ("s i n ( Α )", False, ["Α"], [], "s i n (  Alpha  )"),  # ruff:ignore[ambiguous-unicode-character-string]
        ("t i m e + x", True, ["time", "x"], [], "time + x"),
        ("a c o s h ( a c o s ( x ) )", True, ["x"], [], "acosh ( acos ( x ) )"),
        ("x2+x10", False, ["x"], [], "x 2+x 10"),
        ("e^x2", False, ["x"], [], "e^x 2"),
        ("m y f u n ( x )", False, ["x"], ["myfun"], "myfun ( x )"),
        ("f2(x) + x2", False, ["x"], ["f2"], "f2(x) + x 2"),
        ("Α(x) + x2", False, ["x"], ["Α"], " Alpha (x) + x 2"),  # ruff:ignore[ambiguous-unicode-character-string]
        ("x2 + x2 + f2(x)", False, ["x"], ["f2"], "x 2 + x 2 + f2(x)"),
        ("{:s i n ( x ):}", True, ["x"], [], "sin ( x )"),
        ("l n 4 * c o t (9x)", True, ["x"], [], "ln (4) * cot (9x)"),
        ("s i n c o s x * x", True, ["x"], [], "sin (cos x) * x"),
        ("l n 4 / x", False, ["x"], [], "ln 4 / x"),
        ("s i n * x", True, ["x"], [], "sin ()* x"),
        # A leading Unicode minus negates the argument; a later one ends it
        ("s i n \u2212 x * 2", True, ["x"], [], "sin (- x) * 2"),
        ("s i n x \u2212 x * 2", True, ["x"], [], "sin x - x * 2"),
        # Bare function arguments ended by a "(" that multiplies them
        ("l n x (x+1)", False, ["x"], [], "ln (x) (x+1)"),
        ("l n 2x(x+1)", False, ["x"], [], "ln (2x)(x+1)"),
        ("l n 2(l n 3(x))", False, ["x"], [], "ln (2)(ln (3)(x))"),
        # A "(" that groups an exponent or calls a function stays in the argument
        ("l n x^(2)", False, ["x"], [], "ln x^(2)"),
        ("l n f(x)", False, ["x"], ["f"], "ln f(x)"),
        ("l n f2(x)", False, ["x"], ["f2"], "ln f2(x)"),
        ("l n a t a n 2(y,x)", True, ["x", "y"], [], "ln atan2(y,x)"),
        ("l n a b s (x)(x+1)", False, ["x"], [], "ln (abs (x))(x+1)"),
        ("l n Α(x)", False, ["x"], ["Α"], "ln  Alpha (x)"),  # ruff:ignore[ambiguous-unicode-character-string]
        # Operators the editor writes in AsciiMath form (\div and \ast)
        ("2 ** ** x", False, ["x"], [], "2 * ** x"),
        ("2 ×* x", False, ["x"], [], "2 ** x"),  # ruff:ignore[ambiguous-unicode-character-string]
        ("l n 4 *** x", False, ["x"], [], "ln 4 *** x"),
        ("2+-a -: x", False, ["a"], [], "2+-a / x"),
    ],
)
def test_format_formula_editor_submission(
    submission: str,
    variables: list[str],
    custom_functions: list[str],
    expected: str,
    *,
    allow_trig: bool,
) -> None:
    assert (
        _format_formula_editor_submission(
            submission,
            variables,
            custom_functions,
            allow_trig=allow_trig,
        )
        == expected
    )


@pytest.mark.parametrize(
    ("sub", "expected"),
    [
        ("C o m p l e m e n t ({1},{2})", "Complement ({1},{2})"),
        ("{1} c u p {2} * {3}", "{1} cup {2} * {3}"),
    ],
)
def test_format_formula_editor_submission_with_set_names(
    sub: str, expected: str
) -> None:
    out = _format_formula_editor_submission(
        sub,
        [],
        [],
        allow_trig=False,
        allow_sets=True,
    )
    assert out == expected


@pytest.mark.parametrize(
    ("submission", "latex", "expected"),
    [
        ("2+-a+-b", r"2\pm a+-b", "2±a+-b"),
        (
            "(a+-b)+-sqrt(a+-b)",
            r"\left(a+-b\right)\pm\sqrt{a+-b}",
            "(a+-b)±sqrt(a+-b)",
        ),
        ("a+-b+-c", r"a+{-b}\pm c", "a+-b±c"),
        ("2+-a", "2+-a", "2+-a"),
        ("2+-a", r"2\pm a\pm b", None),
        ("2+-a+-b", "2+-a", None),
    ],
)
def test_restore_plus_minus(submission: str, latex: str, expected: str | None) -> None:
    source = symbolic_source._restore_plus_minus_source(
        symbolic_source.MappedText.from_raw_text(submission), latex
    )
    assert (None if source is None else source.text()) == expected


def test_format_formula_editor_deeply_nested_bare_arguments() -> None:
    depth = 1200
    submission = "s i n f(" * depth + "x" + ")(y)" * depth
    expected = "sin (f(" * depth + "x" + "))(y)" * depth
    assert (
        _format_formula_editor_submission(
            submission, ["x", "y"], ["f"], allow_trig=True
        )
        == expected
    )


@pytest.mark.parametrize(
    ("text", "formula_editor", "expected_text", "expected_offsets"),
    [
        (
            "2×α^2",  # ruff:ignore[ambiguous-unicode-character-string]
            False,
            "2*alpha**2",
            (0, 1, 2, 2, 2, 2, 2, 3, 3, 4),
        ),
        (
            "||x|| + |y|",
            False,
            "abs(abs(x)) + abs(y)",
            (0, 0, 0, 0, 1, 1, 1, 1, 2, 3, 4, 5, 6, 7, 8, 8, 8, 8, 9, 10),
        ),
        (
            "{:s i n 2 * x:}",
            True,
            "sin (2) * x",
            (2, 4, 6, 7, 8, 8, 8, 9, 10, 11, 12),
        ),
        (
            "∣x∣^2 + 2e+3 + 3j",  # ruff:ignore[ambiguous-unicode-character-string]
            False,
            "abs(x)**2 + 2*e+3 + 3*j",
            (
                0,
                0,
                0,
                0,
                1,
                2,
                3,
                3,
                4,
                5,
                6,
                7,
                8,
                9,
                9,
                10,
                11,
                12,
                13,
                14,
                15,
                16,
                16,
            ),
        ),
        ("2 -: x", True, "2 / x", (0, 1, 2, 4, 5)),
        ("2 ** x", True, "2 * x", (0, 1, 2, 4, 5)),
        ("x2", True, "x 2", (0, 1, 1)),
        (
            "{:s i n α * x:}",  # ruff:ignore[ambiguous-unicode-character-string]
            True,
            "sin  (alpha)  * x",
            (2, 4, 6, 7, 8, 8, 8, 8, 8, 8, 8, 8, 8, 9, 10, 11, 12),
        ),
        ("s i n * x", True, "sin ()* x", (0, 2, 4, 5, 6, 6, 6, 7, 8)),
    ],
)
def test_normalize_source_preserves_source_offsets(
    text: str,
    *,
    formula_editor: bool,
    expected_text: str,
    expected_offsets: tuple[int, ...],
) -> None:
    source = _normalize_submission(text, formula_editor=formula_editor)
    assert source.raw_text == text
    assert source.text() == expected_text
    assert tuple(token.raw_offset for token in source.chars) == expected_offsets


@pytest.mark.parametrize(
    ("text", "expected_tokens"),
    [
        ("x\n12", [(0, "x"), (2, "12")]),
        (
            'sin() + """\nsin"""',
            [(0, "sin"), (3, "("), (4, ")"), (6, "+"), (8, '"""\nsin"""')],
        ),
    ],
)
def test_mapped_text_tokenize_supplies_offsets(
    text: str, expected_tokens: list[tuple[int, str]]
) -> None:
    source = symbolic_source.MappedText.from_raw_text(text)
    assert [
        (offset, token.string)
        for offset, token in source.tokenize()
        if token.string.strip()
    ] == expected_tokens


def test_normalize_source_combines_stages_in_order() -> None:
    raw = "∣l n 2 * x∣^2 + 2e+3 + 3j"  # ruff:ignore[ambiguous-unicode-character-string]
    source = _normalize_submission(raw, formula_editor=True)
    assert source.text() == "abs(ln (2) * x)**2 + 2*e+3 + 3*j"


@pytest.mark.parametrize("interpret_absolute_values", [False, True])
@pytest.mark.parametrize(
    ("raw_input", "error_type"),
    [
        ("x # y", psu.HasCommentError),
        (r"x \ y", psu.HasEscapeError),
        ("2×*x", psu.HasInvalidExpressionError),  # ruff:ignore[ambiguous-unicode-character-string]
        ("0.5.2", psu.HasInvalidExpressionError),
        ("{1}", psu.HasSetNotationError),
        ("x²", psu.HasInvalidSymbolError),
    ],
)
def test_normalize_source_always_validates_source(
    raw_input: str,
    error_type: type[psu.BaseSympyError],
    *,
    interpret_absolute_values: bool,
) -> None:
    with pytest.raises(error_type):
        symbolic_source.normalize_source(
            raw_input,
            allow_complex=False,
            allow_sets=False,
            interpret_absolute_values=interpret_absolute_values,
        )


def test_parse_symbolic_submission_serializes_result() -> None:
    result = psu.try_parse_symbolic_submission(
        "|x|",
        ["x"],
    )
    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Abs(sympy.Symbol("x"))
    assert result.json != ""
    assert psu.json_to_sympy(result.json) == result.expr


def test_parse_symbolic_submission_allows_blank_with_default_value() -> None:
    result = psu.try_parse_symbolic_submission("", [], allow_blank=True)

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Integer(0)


def test_parse_symbolic_submission_blank_value_does_not_enable_blank() -> None:
    result = psu.try_parse_symbolic_submission("", [], blank_value="2^3")

    assert isinstance(result, psu.SympyParseFailure)
    assert result.error == "No submitted answer."


def test_configuration_errors_precede_input_normalization() -> None:
    result = psu.try_parse_symbolic_submission(
        "x # 1", ["x"], assumptions={"z": {"positive": True}}
    )
    assert isinstance(result, psu.SympyParseFailure)
    assert result.error.startswith(
        "Question configuration error: Assumptions for variables that are not present: z"
    )


def test_parse_symbolic_submission_contains_normalization_failure() -> None:
    result = psu.try_parse_symbolic_submission(
        "x\r\u222a\u00b7(", ["x"], allow_sets=True
    )
    assert isinstance(result, psu.SympyParseFailure)
    assert result.error.startswith("Unexpected error: ")


def test_parse_symbolic_submission_accepts_multiline_expression() -> None:
    result = psu.try_parse_symbolic_submission("(x\n + y)", ["x", "y"])
    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    x, y = sympy.symbols("x y")
    assert result.expr == x + y
