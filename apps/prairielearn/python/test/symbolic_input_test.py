import string
from collections.abc import Callable
from typing import cast

import prairielearn.sympy_utils as psu
import pytest
import sympy


def _normalize_symbolic_input(
    text: str,
    *,
    formula_editor: bool = False,
    allow_sets: bool = False,
) -> psu._MappedText:
    return psu._normalize_symbolic_input(
        text,
        ["alpha", "x", "y", "j"],
        [],
        formula_editor=formula_editor,
        latex=None,
        allow_trig_functions=True,
        allow_complex=False,
        allow_sets=allow_sets,
    )


def _format_absolute_values(submission: str, *, allow_sets: bool = False) -> str:
    source = psu._MappedText.from_raw_text(submission)
    return psu._convert_absolute_values_source(source, allow_sets=allow_sets).text()


def _format_formula_editor_submission(
    submission: str,
    variables: list[str],
    custom_functions: list[str],
    *,
    allow_trig: bool,
    allow_sets: bool = False,
) -> str:
    source = psu._normalize_unicode_source(
        psu._MappedText.from_raw_text(submission), formula_editor=True
    )
    return psu._format_formula_editor_source(
        source,
        variables,
        custom_functions,
        powered_function_names=frozenset(
            psu.get_builtin_callable_functions(
                allow_trig_functions=allow_trig, allow_sets=allow_sets
            )
            & psu.const.functions_with_exponents
        ),
        allow_trig_functions=allow_trig,
        allow_complex=False,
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
    source = psu._restore_plus_minus_source(
        psu._MappedText.from_raw_text(submission), latex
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
def test_symbolic_input_normalization_preserves_source_offsets(
    text: str,
    *,
    formula_editor: bool,
    expected_text: str,
    expected_offsets: tuple[int, ...],
) -> None:
    source = _normalize_symbolic_input(text, formula_editor=formula_editor)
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
    source = psu._MappedText.from_raw_text(text)
    assert [
        (offset, token.string)
        for offset, token in source.tokenize()
        if token.string.strip()
    ] == expected_tokens


def test_symbolic_input_normalization_combines_stages_in_order() -> None:
    raw = "∣l n 2 * x∣^2 + 2e+3 + 3j"  # ruff:ignore[ambiguous-unicode-character-string]
    source = _normalize_symbolic_input(raw, formula_editor=True)
    assert source.text() == "abs(ln (2) * x)**2 + 2*e+3 + 3*j"


def test_parse_symbolic_submission_serializes_result() -> None:
    result = psu.try_parse_symbolic_submission(
        "|x|",
        ["x"],
    )
    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Abs(sympy.Symbol("x"))
    assert result.json != ""
    assert psu.json_to_sympy(result.json) == result.expr


@pytest.mark.parametrize(
    ("function_name", "sympy_function", "formula_editor", "power_syntax", "exponent"),
    [
        ("sin", sympy.sin, False, "^2", 2),
        ("cos", sympy.cos, True, "^2", 2),
        ("tan", sympy.tan, True, "^2", 2),
        ("csc", sympy.csc, True, "^2", 2),
        ("sec", sympy.sec, True, "^2", 2),
        ("cot", sympy.cot, True, "^2", 2),
        ("sin", sympy.sin, True, "^(3)", 3),
        ("sin", sympy.sin, False, "^( 3 )", 3),
        ("sin", sympy.sin, False, "**2", 2),
        ("sin", sympy.sin, True, "**2", 2),
    ],
)
def test_symbolic_input_parses_trig_function_exponent_with_parenthesized_argument(
    function_name: str,
    sympy_function: type[sympy.core.function.DefinedFunction],
    *,
    formula_editor: bool,
    power_syntax: str,
    exponent: int,
) -> None:
    submitted_name = " ".join(function_name) if formula_editor else function_name
    submission = f"{submitted_name} {power_syntax}(x)"
    result = psu.try_parse_symbolic_submission(
        submission, ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy_function(sympy.Symbol("x")) ** exponent


@pytest.mark.parametrize("formula_editor", [False, True])
def test_symbolic_input_parses_trig_power_with_bare_argument(
    *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"{function_name}^2x", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.sin(sympy.Symbol("x")) ** 2


@pytest.mark.parametrize(
    ("function_name", "sympy_function", "power_syntax", "operator"),
    [
        ("sin", sympy.sin, "^2", "*"),
        ("sin", sympy.sin, "^2", "/"),
        ("sin", sympy.sin, "^(2)", "*"),
        ("cot", sympy.cot, "^(2)", "/"),
    ],
)
def test_formula_editor_powered_trig_bare_argument_scope(
    function_name: str,
    sympy_function: type[sympy.core.function.DefinedFunction],
    power_syntax: str,
    operator: str,
) -> None:
    submitted_name = " ".join(function_name)
    result = psu.try_parse_symbolic_submission(
        f"{submitted_name} {power_syntax} x {operator} y",
        ["x", "y"],
        formula_editor=True,
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    function_power = sympy_function(sympy.Symbol("x")) ** 2
    expected = (
        function_power * sympy.Symbol("y")
        if operator == "*"
        else function_power / sympy.Symbol("y")
    )
    assert result.expr == expected


@pytest.mark.parametrize(
    ("submission", "sympy_function", "operator"),
    [
        ("sin^2 x * y", sympy.sin, "*"),
        ("s i n^2 x * y", sympy.sin, "*"),
        ("sin^2 x / y", sympy.sin, "/"),
        ("cos**2 x * y", sympy.cos, "*"),
        ("csc^2 x * y", sympy.csc, "*"),
    ],
)
def test_formula_editor_powered_trig_bare_argument_without_space_before_exponent(
    submission: str,
    sympy_function: type[sympy.core.function.DefinedFunction],
    operator: str,
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x", "y"], formula_editor=True
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    function_power = sympy_function(sympy.Symbol("x")) ** 2
    expected = (
        function_power * sympy.Symbol("y")
        if operator == "*"
        else function_power / sympy.Symbol("y")
    )
    assert result.expr == expected


@pytest.mark.parametrize(
    "submission",
    ["s i n ^2 * y", "sin^2*y", "c o s ^(2) * y"],
)
def test_formula_editor_powered_trig_requires_argument_before_multiplication(
    submission: str,
) -> None:
    result = psu.try_parse_symbolic_submission(submission, ["y"], formula_editor=True)

    assert isinstance(result, psu.SympyParseFailure)
    assert "wrong number of arguments" in result.error


def test_formula_editor_powered_trig_parenthesized_argument_scope() -> None:
    result = psu.try_parse_symbolic_submission(
        "s i n ^2(x) * y", ["x", "y"], formula_editor=True
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.sin(sympy.Symbol("x")) ** 2 * sympy.Symbol("y")


@pytest.mark.parametrize(
    ("submission", "formula_editor", "expected"),
    [
        ("s i n ^2(x)^3", True, sympy.sin(sympy.Symbol("x")) ** 6),
        ("s i n ^2(x)^-1", True, sympy.sin(sympy.Symbol("x")) ** -2),
        ("sin^2(x)^3", False, sympy.sin(sympy.Symbol("x")) ** 6),
        ("l n s i n ^2(x)", True, sympy.log(sympy.sin(sympy.Symbol("x")) ** 2)),
        ("c o s s i n ^2(x)", True, sympy.cos(sympy.sin(sympy.Symbol("x")) ** 2)),
    ],
)
def test_parenthesized_powered_trig_call_scope(
    submission: str, *, formula_editor: bool, expected: sympy.Expr
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        (
            "l n x s i n ^2(x)",
            sympy.log(sympy.Symbol("x") * sympy.sin(sympy.Symbol("x")) ** 2),
        ),
        (
            "l n 2c o s ^3(x)",
            sympy.log(2 * sympy.cos(sympy.Symbol("x")) ** 3),
        ),
        (
            "l n x s i n ^2(x) y",
            sympy.log(
                sympy.Symbol("x")
                * sympy.Symbol("y")
                * sympy.sin(sympy.Symbol("x")) ** 2
            ),
        ),
        (
            "l n x s i n ^2(x)+y",
            sympy.log(sympy.Symbol("x") * sympy.sin(sympy.Symbol("x")) ** 2)
            + sympy.Symbol("y"),
        ),
    ],
)
def test_formula_editor_bare_argument_containing_powered_trig_call(
    submission: str, expected: sympy.Expr
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x", "y"], formula_editor=True
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


@pytest.mark.parametrize(
    ("submission", "formula_editor"),
    [
        ("s i n ^2 c o s ^2(x) * y", True),
        ("sin^2(cos^2(x))*y", False),
    ],
)
def test_nested_powered_trig_argument_scope(
    submission: str, *, formula_editor: bool
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x", "y"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.sin(
        sympy.cos(sympy.Symbol("x")) ** 2
    ) ** 2 * sympy.Symbol("y")


def test_powered_trig_call_followed_by_number() -> None:
    result = psu.try_parse_symbolic_submission("sin^2(x)2", ["x"])

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == 2 * sympy.sin(sympy.Symbol("x")) ** 2


@pytest.mark.parametrize("formula_editor", [False, True])
@pytest.mark.parametrize("parenthesized", [False, True])
def test_powered_trig_factorial_scope(
    *, formula_editor: bool, parenthesized: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    argument = "(x)" if parenthesized else " x"
    result = psu.try_parse_symbolic_submission(
        f"{function_name}^3{argument}!", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    expected = (
        sympy.factorial(sympy.sin(sympy.Symbol("x")) ** 3)
        if parenthesized
        else sympy.sin(sympy.factorial(sympy.Symbol("x"))) ** 3
    )
    assert result.expr == expected


@pytest.mark.parametrize("formula_editor", [False, True])
def test_powered_trig_factorial_followed_by_multiplication(
    *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"{function_name}^2(x)!*y", ["x", "y"], formula_editor=formula_editor
    )

    x, y = sympy.symbols("x y")
    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.factorial(sympy.sin(x) ** 2) * y


def test_nested_powered_trig_argument_followed_by_factorial() -> None:
    result = psu.try_parse_symbolic_submission("sin^2(cos^2(x)!)", ["x"])

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert (
        result.expr
        == sympy.sin(sympy.factorial(sympy.cos(sympy.Symbol("x")) ** 2)) ** 2
    )


@pytest.mark.parametrize(
    ("function_name", "power_syntax", "formula_editor"),
    [
        ("sin", "^0", False),
        ("sin", "^0", True),
        ("sin", "^-1", True),
        ("csc", "^-1", True),
    ],
)
def test_symbolic_input_rejects_nonpositive_trig_function_exponents(
    function_name: str, power_syntax: str, *, formula_editor: bool
) -> None:
    submitted_name = " ".join(function_name) if formula_editor else function_name
    result = psu.try_parse_symbolic_submission(
        f"{submitted_name} {power_syntax}(x)", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "must be a positive integer literal" in result.error


@pytest.mark.parametrize(
    ("function_name", "inverse_name", "sympy_function"),
    [
        ("sin", "asin", sympy.asin),
        ("cos", "acos", sympy.acos),
        ("tan", "atan", sympy.atan),
    ],
)
def test_symbolic_input_suggests_supported_inverse_trig_function(
    function_name: str,
    inverse_name: str,
    sympy_function: type[sympy.core.function.DefinedFunction],
) -> None:
    result = psu.try_parse_symbolic_submission(f"{function_name}^-1(x)", ["x"])

    assert isinstance(result, psu.SympyParseFailure)
    assert f"use <code>{inverse_name}(x)</code>" in result.error
    inverse_result = psu.try_parse_symbolic_submission(f"{inverse_name}(x)", ["x"])
    assert isinstance(inverse_result, psu.SymbolicSubmissionParseSuccess)
    assert inverse_result.expr == sympy_function(sympy.Symbol("x"))


@pytest.mark.parametrize("formula_editor", [False, True])
@pytest.mark.parametrize("space", ["", " "])
@pytest.mark.parametrize("power_syntax", ["^-1", "^x"])
def test_symbolic_input_rejects_invalid_trig_power_after_numeric_coefficient(
    space: str, power_syntax: str, *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"2{space}{function_name}{power_syntax}(x)",
        ["x"],
        formula_editor=formula_editor,
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "must be a positive integer literal" in result.error


@pytest.mark.parametrize("formula_editor", [False, True])
def test_symbolic_input_allows_valid_trig_power_after_numeric_coefficient(
    *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"2{function_name}^2(x)", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == 2 * sympy.sin(sympy.Symbol("x")) ** 2


@pytest.mark.parametrize(
    ("submission", "formula_editor", "expected"),
    [
        ("sin^2j", False, sympy.sin(sympy.Symbol("j")) ** 2),
        ("s i n ^2j", True, sympy.sin(sympy.Symbol("j")) ** 2),
        ("sin^2e+1", False, sympy.sin(sympy.E) ** 2 + 1),
        ("s i n ^2e+1", True, sympy.sin(sympy.E) ** 2 + 1),
    ],
)
def test_trig_power_before_numeric_suffix_argument(
    submission: str, *, formula_editor: bool, expected: sympy.Expr
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["j"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


@pytest.mark.parametrize(
    ("submission", "allow_complex"),
    [("sin^2jx", False), ("sin^2j", True)],
)
def test_trig_power_does_not_split_imaginary_literal(
    submission: str, *, allow_complex: bool
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x"], allow_complex=allow_complex
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "must be a positive integer literal" in result.error


def test_trig_power_validation_skips_variable_named_sin() -> None:
    result = psu.try_parse_symbolic_submission(
        "sin^0*x", ["sin", "x"], allow_trig_functions=False
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Symbol("x")


@pytest.mark.parametrize("formula_editor", [False, True])
def test_trig_power_rewrite_does_not_match_identifier_suffix(
    *, formula_editor: bool
) -> None:
    result = psu.try_parse_symbolic_submission(
        "x2sin^2(x)", ["x2sin", "x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Symbol("x2sin") ** 2 * sympy.Symbol("x")


def test_formula_editor_bare_function_does_not_match_identifier_suffix() -> None:
    result = psu.try_parse_symbolic_submission(
        "x2sin ^2 x * y", ["x2sin", "x", "y"], formula_editor=True
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == sympy.Symbol("x2sin") ** 2 * sympy.Symbol("x") * sympy.Symbol(
        "y"
    )


@pytest.mark.parametrize(
    ("function_name", "submission"),
    [
        ("J", "2J x * y"),
        ("J", "2J x(y)"),
        ("j", "2j x * y"),
    ],
)
def test_formula_editor_bare_custom_function_after_coefficient(
    function_name: str, submission: str
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission,
        ["x", "y"],
        formula_editor=True,
        custom_functions=[function_name],
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    x, y = sympy.symbols("x y")
    assert result.expr == 2 * y * cast(Callable, sympy.Function(function_name))(x)


@pytest.mark.parametrize("function_name", ["csc", "sec", "cot"])
def test_symbolic_input_does_not_suggest_unsupported_inverse_trig_function(
    function_name: str,
) -> None:
    result = psu.try_parse_symbolic_submission(f"{function_name}^-1(x)", ["x"])

    assert isinstance(result, psu.SympyParseFailure)
    assert "For the inverse function" not in result.error


@pytest.mark.parametrize("formula_editor", [False, True])
@pytest.mark.parametrize(
    "power_syntax",
    [
        "^(0)",
        "^(-1)",
        "**(-1)",
        "^(1/2)",
        "^(2+1)",
        "^((2))",
        "^(2)^x",
        "^(2)**x",
        "^2^x",
        "^x",
        "^2.0",
        "^2_0",
    ],
)
def test_symbolic_input_rejects_nonliteral_trig_function_exponents(
    power_syntax: str, *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"{function_name} {power_syntax}(x)", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "must be a positive integer literal" in result.error


@pytest.mark.parametrize("formula_editor", [False, True])
def test_symbolic_input_rejects_factorial_in_trig_exponent(
    *, formula_editor: bool
) -> None:
    function_name = "s i n" if formula_editor else "sin"
    result = psu.try_parse_symbolic_submission(
        f"{function_name}^3!x", ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SympyParseFailure)
    assert "must be a positive integer literal" in result.error


@pytest.mark.parametrize("formula_editor", [False, True])
@pytest.mark.parametrize(
    ("submission", "expected"),
    [
        ("x^-1", 1 / sympy.Symbol("x")),
        ("(sin(x))^-1", 1 / sympy.sin(sympy.Symbol("x"))),
    ],
)
def test_symbolic_input_allows_ordinary_nonpositive_powers(
    submission: str, expected: sympy.Expr, *, formula_editor: bool
) -> None:
    result = psu.try_parse_symbolic_submission(
        submission, ["x"], formula_editor=formula_editor
    )

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == expected


def test_symbolic_input_does_not_restrict_other_function_powers() -> None:
    result = psu.try_parse_symbolic_submission("ln^0(x)", ["x"])

    assert isinstance(result, psu.SymbolicSubmissionParseSuccess)
    assert result.expr == 1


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
