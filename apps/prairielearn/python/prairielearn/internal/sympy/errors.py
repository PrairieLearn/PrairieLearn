"""Symbolic parsing errors and source diagnostics."""

import html
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any

from .types import ASTSympyType, SympyParseFailure

SYMPY_PARSE_ERROR_WITHOUT_LOCATION = (
    "Your answer has a syntax error. "
    "This issue might be caused by mismatched parentheses or some other misplaced symbol."
)


class BaseSympyError(Exception):
    """Exception base class for SymPy parsing errors"""


@dataclass(frozen=True, slots=True)
class SymbolicInputNormalizationError(BaseSympyError):
    message: str


class HasConflictingVariableError(BaseSympyError):
    pass


class HasConflictingFunctionError(BaseSympyError):
    pass


class HasInvalidAssumptionError(BaseSympyError):
    pass


@dataclass
class HasFloatError(BaseSympyError):
    n: float


class HasComplexError(BaseSympyError):
    pass


@dataclass
class HasSetNotationError(BaseSympyError):
    pass


@dataclass
class HasSetExpressionError(BaseSympyError):
    message: str


@dataclass
class HasInvalidExpressionError(BaseSympyError):
    offset: int


@dataclass
class HasInvalidFunctionError(BaseSympyError):
    offset: int
    text: str


@dataclass
class FunctionNameWithoutArgumentsError(BaseSympyError):
    offset: int
    text: str


@dataclass
class HasParseError(BaseSympyError):
    offset: int


@dataclass
class HasEscapeError(BaseSympyError):
    offset: int


@dataclass
class HasCommentError(BaseSympyError):
    offset: int


@dataclass
class HasInvalidSymbolError(BaseSympyError):
    symbol: str
    offset: int | None = None


# Deprecated / unused, kept for backwards compatibility.
@dataclass
class HasInvalidVariableError(BaseSympyError):
    """Deprecated / unused."""

    offset: int
    text: str


@dataclass
class HasArgumentTypeError(BaseSympyError):
    fn: str
    got: ASTSympyType
    allowable_types: Sequence[ASTSympyType]
    arg_idx: int
    offset: int = -1

    def format_allowable_types(self) -> str:
        if len(self.allowable_types) == 1:
            return f"a {self.allowable_types[0]}"
        return f"either {format_comma_separated(list(dict.fromkeys(self.allowable_types)))}"


@dataclass
class HasFunctionArityError(BaseSympyError):
    fn: str
    provided: int
    expected: str
    offset: int = -1


def format_comma_separated(items: Iterable[Any], last_conjunction: str = "or") -> str:
    comma_sep = ", ".join(map(str, items))
    return f" {last_conjunction} ".join(comma_sep.rsplit(", ", maxsplit=1))


def point_to_error(raw_input: str, ind: int, w: int = 5) -> str:
    """Generate a string with a pointer to error in expr with index ind.

    If ind is -1, returns the full expression without a caret pointer.

    Returns:
        A string with the error location in the expression.
    """
    if ind == -1:
        return html.escape(raw_input)

    left_context = re.split(r"[\r\n]", raw_input[max(0, ind - w) : ind])[-1]
    right_context = re.split(r"[\r\n]", raw_input[ind : ind + w], maxsplit=1)[0]
    w_left = "".join("\t" if char == "\t" else " " for char in left_context)
    w_right = " " * len(right_context)
    initial = html.escape(left_context + right_context)
    return f"{initial}\n{w_left}^{w_right}"


def find_symbol_offset(expr: str, symbol: str) -> int:
    """Return an approximate offset for symbol in expr for caret rendering."""
    pattern = re.compile(rf"(?<!\w){re.escape(symbol)}(?!\w)")
    ind = -1
    for match in pattern.finditer(expr):
        ind = match.start()
    if ind != -1:
        return ind
    return expr.rfind(symbol)


def function_power_error_message(function: str, *, invalid_exponent: bool) -> str:
    escaped = html.escape(function)
    if invalid_exponent:
        return (
            f"The exponent on <code>{escaped}</code> must be a positive integer literal "
            f"or -1 (for example, <code>{escaped}^2(x)</code> or "
            f"<code>{escaped}^-1(x)</code>)."
        )
    return (
        "Only sin, cos, tan, csc, sec, and cot may have a power before the argument. "
        f"To raise the result instead, write <code>({escaped}(x))^2</code>."
    )


def parse_failure_from_exception(
    raw_input: str, exc: Exception, *, allow_complex: bool
) -> SympyParseFailure:
    match exc:
        case SymbolicInputNormalizationError():
            return SympyParseFailure(exc.message)
        case HasFloatError():
            return SympyParseFailure(
                f"Your answer contains the floating-point number {exc.n}. "
                f"All numbers must be expressed as integers (or ratios of integers)."
            )
        case HasComplexError():
            err_string = [
                "Your answer contains a complex number. ",
                "All numbers must be expressed as integers (or ratios of integers). ",
            ]

            if allow_complex:
                err_string.append(
                    "To include a complex number in your expression, write it as the product "
                    "of an integer with the imaginary unit <code>i</code> or <code>j</code>."
                )

            return SympyParseFailure("".join(err_string))
        case HasSetNotationError():
            return SympyParseFailure(
                "Your answer contains set notation, but set notation is not allowed for this question."
            )
        case HasInvalidExpressionError():
            if exc.offset == -1:
                return SympyParseFailure("Your answer has an invalid expression.")
            return SympyParseFailure(
                f"Your answer has an invalid expression. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasInvalidFunctionError():
            if exc.offset == -1:
                return SympyParseFailure(
                    f'Your answer calls an invalid function "{exc.text}".'
                )
            return SympyParseFailure(
                f'Your answer calls an invalid function "{exc.text}". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case FunctionNameWithoutArgumentsError():
            if exc.offset == -1:
                return SympyParseFailure(
                    f'Your answer mentions the function "{exc.text}" without applying it to anything.'
                )
            return SympyParseFailure(
                f'Your answer mentions the function "{exc.text}" without '
                "applying it to anything. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasInvalidSymbolError():
            offset = (
                exc.offset
                if exc.offset is not None
                else find_symbol_offset(raw_input, exc.symbol)
            )
            return SympyParseFailure(
                f'Your answer refers to an invalid symbol "{exc.symbol}". '
                f"<br><br><pre>{point_to_error(raw_input, offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasArgumentTypeError():
            error_text = (
                f"Your answer provides the wrong types to {exc.fn}. "
                f"It was expecting {exc.format_allowable_types()}, but got a {exc.got} "
                f"for argument #{exc.arg_idx + 1} instead."
            )
            if exc.offset != -1:
                return SympyParseFailure(
                    f"{error_text} <br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                    "Note that the location of the syntax error is approximate."
                )
            return SympyParseFailure(error_text)
        case HasFunctionArityError():
            error_text = f"Your answer provides the wrong number of arguments to '{exc.fn}', expected {exc.expected}."
            if exc.offset != -1:
                return SympyParseFailure(
                    f"{error_text} <br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                    "Note that the location of the syntax error is approximate."
                )
            return SympyParseFailure(error_text)
        case HasParseError():
            # Special case where there is no error offset to point at. In practice, this is almost always a missing closing
            # parenthesis that SymPy only catches at the end of parsing, so try to give a slightly more helpful error message.
            if exc.offset == -1:
                return SympyParseFailure(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
            return SympyParseFailure(
                f"Your answer has a syntax error. "
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasEscapeError():
            return SympyParseFailure(
                f'Your answer must not contain the character "\\". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasCommentError():
            return SympyParseFailure(
                f'Your answer must not contain the character "#". '
                f"<br><br><pre>{point_to_error(raw_input, exc.offset)}</pre>"
                "Note that the location of the syntax error is approximate."
            )
        case HasConflictingVariableError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. "
                "The variable list contains a name that conflicts with a built-in constant. "
                "Please contact the course staff."
            )
        case HasConflictingFunctionError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. "
                "The custom function list contains a name that conflicts with a built-in function. "
                "Please contact the course staff."
            )
        case HasInvalidAssumptionError():
            return SympyParseFailure(
                f"Question configuration error: {exc}. Please contact the course staff."
            )
        case _:
            return SympyParseFailure(
                f"Unexpected error: {exc}. Please contact the course staff."
            )
