"""Mapped source text and normalization for symbolic parsing."""

import html
import re
import unicodedata
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from functools import lru_cache
from io import StringIO
from itertools import chain, pairwise
from tokenize import NAME, NUMBER, TokenError, TokenInfo, generate_tokens

from prairielearn.misc_utils import full_unidecode

from . import constants as const
from .errors import (
    SYMPY_PARSE_ERROR_WITHOUT_LOCATION,
    HasCommentError,
    HasEscapeError,
    HasInvalidExpressionError,
    HasInvalidSymbolError,
    HasParseError,
    HasSetNotationError,
    SymbolicInputNormalizationError,
    function_power_error_message,
)
from .names import (
    get_builtin_functions,
    greek_unicode_transform,
)

_SET_DIFFERENCE_TRANSLATION = str.maketrans({"\\": "-", "\u2216": "-"})
_TRAILING_IDENTIFIER_PATTERN = re.compile(r"[A-Za-z_]\w*$")
_ABSOLUTE_VALUE_PATTERN = re.compile(
    r"(\|\s*[a-zA-Z0-9(+\-]([^|]*[a-zA-Z0-9!)])\s*\|)|(\|\s*[a-zA-Z0-9]\s*\|)"
)


@dataclass(frozen=True, slots=True)
class SourceSpan:
    """Half-open offsets into raw symbolic input."""

    start: int
    end: int


@dataclass(frozen=True, slots=True)
class MappedChar:
    """One transformed character and its offset in the raw source."""

    value: str
    raw_offset: int

    def __post_init__(self) -> None:
        """Validate that this token represents one transformed character."""
        if len(self.value) != 1:
            raise ValueError(f"{type(self)} must contain exactly one character")

    def replace_with(self, text: Sequence[str]) -> "tuple[MappedChar, ...]":
        """Map each character in text to this character's raw source offset."""
        return tuple(MappedChar(char, self.raw_offset) for char in text)


@dataclass(frozen=True, slots=True)
class MappedEdit:
    """Replace a half-open span of the current mapped text."""

    start: int
    end: int
    replacement: tuple[MappedChar, ...]


@dataclass(frozen=True, slots=True)
class MappedText:
    """Transformed characters mapped to offsets in the immutable raw source."""

    raw_text: str
    chars: tuple[MappedChar, ...]

    def __post_init__(self) -> None:
        """Validate that token provenance refers to the raw source in order."""
        if any(
            token.raw_offset < 0 or token.raw_offset >= len(self.raw_text)
            for token in self.chars
        ):
            raise ValueError("MappedText offsets must refer to the raw source")
        if any(
            left.raw_offset > right.raw_offset
            for left, right in zip(self.chars, self.chars[1:], strict=False)
        ):
            raise ValueError("MappedText offsets must be nondecreasing")

    def text(self) -> str:
        return "".join(token.value for token in self.chars)

    def tokenize(self) -> Iterator[tuple[int, TokenInfo]]:
        stream = StringIO(self.text())
        row_starts: list[int] = []

        def readline() -> str:
            row_starts.append(stream.tell())
            return stream.readline()

        try:
            for token in generate_tokens(readline):
                yield row_starts[token.start[0] - 1] + token.start[1], token
        except IndentationError as exc:
            offset = -1
            if exc.lineno is not None and exc.text is not None:
                column = len(exc.text) - len(exc.text.lstrip())
                offset = self.chars[row_starts[exc.lineno - 1] + column].raw_offset
            raise HasParseError(offset) from exc

    @classmethod
    def from_raw_text(cls, text: str) -> "MappedText":
        """Make a new MappedText with the default source offsets"""
        return cls(
            text,
            tuple(MappedChar(char, offset) for offset, char in enumerate(text)),
        )

    def with_chars(self, chars: Iterable[MappedChar]) -> "MappedText":
        """Build transformed source from characters mapped to the same raw source."""
        return MappedText(self.raw_text, tuple(chars))

    def map_chars(
        self,
        transformation: Callable[[int, str], str],
    ) -> "MappedText":
        """Replace each character, preserving its raw offset for every replacement.

        Callback indices refer to the current characters, before any replacements.

        Returns:
            A new source with the character replacements applied.
        """
        return self.with_chars(
            replacement
            for index, char in enumerate(self.chars)
            for replacement in char.replace_with(transformation(index, char.value))
        )

    def edit(
        self, start: int, end: int, text: str, *, anchor: int | None = None
    ) -> MappedEdit:
        """Construct an edit mapping replacement text to one source character.

        The anchor is a current character index, defaulting to start. Nonempty
        insertions at the end require an explicit anchor. Empty text deletes the
        span without requiring an anchor.

        Returns:
            An edit whose replacement characters share the anchor's raw offset.
        """
        anchor_index = start if anchor is None else anchor
        replacement = self.chars[anchor_index].replace_with(text) if text else ()
        return MappedEdit(start, end, replacement)

    def apply_edits(self, edits: Iterable[MappedEdit]) -> "MappedText":
        """Apply ordered, non-overlapping edits using current character indices.

        Zero-width spans insert text, retaining the supplied order for insertions
        at the same position. Replacement characters retain their supplied offsets.

        Returns:
            A new source with the edits applied.

        Raises:
            ValueError: If spans are unordered, overlapping, or outside the source.
        """
        chars: list[MappedChar] = []
        position = 0
        for edit in edits:
            if not position <= edit.start <= edit.end <= len(self.chars):
                raise ValueError(
                    "MappedText edits must be ordered, non-overlapping, and within the source"
                )
            chars.extend(self.chars[position : edit.start])
            chars.extend(edit.replacement)
            position = edit.end
        chars.extend(self.chars[position:])
        return self.with_chars(chars)


def _normalize_unicode_source(
    source: MappedText,
    *,
    formula_editor: bool = False,
    allow_sets: bool = False,
) -> MappedText:
    """Normalize Unicode while retaining the raw offset of every output character."""

    def normalize_char(index: int, char: str) -> str:
        if allow_sets:
            char = char.translate(_SET_DIFFERENCE_TRANSLATION)
        normalized_char = char
        if char in const.unicode_operators:
            normalized_char = const.unicode_operators[char]
        elif char in const.plus_minus_operators or (
            not char.isascii()
            and unicodedata.decomposition(char).startswith(("<super>", "<sub>"))
        ):
            # unidecode would turn "±" into "+-" and "x²" into "x2" (i.e. 2*x). The
            # formula editor writes exponents and subscripts with "^" and "_".
            raise HasInvalidSymbolError(char, source.chars[index].raw_offset)
        # Single-char codepoints only; multi-char keys like "cup" are unidecoded
        # character-by-character (a no-op for ASCII).
        elif char not in const.set_operators:
            greek_normalized = greek_unicode_transform(char)
            normalized_char = full_unidecode(greek_normalized)
            # unidecode uses "[?]" for characters it doesn't know, which would
            # otherwise be misreported as set notation.
            if normalized_char == "[?]" and char != normalized_char:
                raise HasInvalidSymbolError(char, source.chars[index].raw_offset)
            if formula_editor and greek_normalized != char:
                normalized_char = f" {' '.join(normalized_char)} "

        return normalized_char

    return source.map_chars(normalize_char)


def _validate_multiplication(source: MappedText) -> None:
    """Reject multiplication signs that normalization would turn into exponentiation."""
    for left_index, left in enumerate(source.chars):
        if left.value != "*":
            continue

        right_index = left_index + 1
        while (
            right_index < len(source.chars)
            and source.chars[right_index].value.isspace()
        ):
            right_index += 1
        if right_index >= len(source.chars) or source.chars[right_index].value != "*":
            continue

        left_offset = left.raw_offset
        right_offset = source.chars[right_index].raw_offset
        if source.raw_text[right_offset] != "*":
            raise HasInvalidExpressionError(right_offset)
        if source.raw_text[left_offset] != "*":
            raise HasInvalidExpressionError(left_offset)
        if right_index > left_index + 1:
            raise HasInvalidExpressionError(left_offset)


def _validate_adjacent_numbers(source: MappedText) -> None:
    """Reject numeric tokens that implicit multiplication would silently combine."""
    previous_number_end: tuple[int, int] | None = None
    try:
        for offset, token in source.tokenize():
            if token.type != NUMBER:
                previous_number_end = None
                continue

            if token.start == previous_number_end:
                raise HasInvalidExpressionError(source.chars[offset].raw_offset)

            previous_number_end = token.end
    except TokenError:
        # The normal parsing path will report incomplete token streams.
        return


def _validate_source_tokens(source: MappedText, *, allow_sets: bool) -> None:
    """Reject ambiguous multiplication, escapes, comments, and disabled notation."""
    _validate_multiplication(source)

    escape = next((char for char in source.chars if char.value == "\\"), None)
    if escape is not None:
        raise HasEscapeError(escape.raw_offset)
    comment = next((char for char in source.chars if char.value == "#"), None)
    if comment is not None:
        raise HasCommentError(comment.raw_offset)
    for left, middle, right in zip(
        source.chars,
        source.chars[1:],
        source.chars[2:],
        strict=False,
    ):
        if left.value == middle.value == right.value == "*":
            raise HasInvalidExpressionError(left.raw_offset)
    if comparison := re.search(r"==|!=|>=|<=|>|<", source.text()):
        raise HasInvalidExpressionError(source.chars[comparison.start()].raw_offset)
    if not allow_sets and any(
        char.value in r"[]{}∪∩&|"  # ruff:ignore[ambiguous-unicode-character-string]
        for char in source.chars
    ):
        raise HasSetNotationError


def _rewrite_operator_and_numeric_syntax(
    source: MappedText, *, allow_complex: bool
) -> MappedText:
    """Rewrite powers, signed Euler notation, and imaginary-number literals."""

    def rewrite_char(index: int, char: str) -> str:
        previous = source.chars[index - 1].value if index > 0 else None
        following = (
            source.chars[index + 1].value if index + 1 < len(source.chars) else None
        )
        if char == "^":
            return "**"
        if (
            previous is not None
            and previous.isdecimal()
            and char in "eE"
            and following is not None
            and following in "+-"
        ):
            return f"*{char}"
        if (
            not allow_complex
            and previous is not None
            and previous.isdecimal()
            and char in "jJ"
            and (
                following is None or not following.isascii() or not following.isalnum()
            )
        ):
            return f"*{char}"
        return char

    return source.map_chars(rewrite_char)


_PLUS_MINUS_LATEX_PATTERN = re.compile(r"\\pm(?![a-zA-Z])|\+[{}]*-")


def _restore_plus_minus_source(source: MappedText, latex: str) -> MappedText | None:
    r"""Restore formula-editor ``+-`` sequences that came from ``\pm``."""
    from_plus_minus = [
        match.group(0).startswith("\\")
        for match in _PLUS_MINUS_LATEX_PATTERN.finditer(latex)
    ]
    matches = list(re.finditer(r"\+-", source.text()))
    if len(matches) != len(from_plus_minus):
        return None
    if not any(from_plus_minus):
        return source

    return source.apply_edits(
        source.edit(match.start(), match.end(), "±")
        for match, is_plus_minus in zip(matches, from_plus_minus, strict=True)
        if is_plus_minus
    )


def _delete_literal(source: MappedText, literal: str) -> MappedText:
    return source.apply_edits(
        source.edit(match.start(), match.end(), "")
        for match in re.finditer(re.escape(literal), source.text())
    )


def _replace_editor_operators(
    source: MappedText,
) -> MappedText:
    text = source.text()
    edits: list[MappedEdit] = []
    index = 0
    while index < len(text):
        if text.startswith("-:", index):
            edits.append(source.edit(index, index + 2, "/"))
            index += 2
            continue
        if text.startswith(" ** ", index):
            left_star = source.chars[index + 1]
            right_star = source.chars[index + 2]
            if (
                source.raw_text[left_star.raw_offset] == "*"
                and source.raw_text[right_star.raw_offset] == "*"
            ):
                edits.append(source.edit(index + 2, index + 3, ""))
                index += 4
                continue
        index += 1
    return source.apply_edits(edits)


def _build_formula_editor_tokens(
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> list[str]:
    tokens = list(
        chain(
            const.standard_operators,
            get_builtin_functions(
                allow_trig_functions=allow_trig_functions,
                allow_sets=allow_sets,
                include_set_operators=True,
            ),
            custom_functions,
            variables,
        )
    )
    tokens.extend(
        decoded
        for token in tokens
        if (decoded := greek_unicode_transform(token)) and decoded != token
    )
    return [token for token in tokens if len(token) > 1 and token != "**"]


def _merge_spaced_source(source: MappedText, tokens: Sequence[str]) -> MappedText:
    spaced = sorted((" ".join(token) for token in tokens), key=len, reverse=True)

    edits: list[MappedEdit] = []
    text = source.text()
    index = 0
    while index < len(text):
        for spaced_token in spaced:
            if text.startswith(spaced_token, index):
                end = index + len(spaced_token)
                edits.append(MappedEdit(index, end, source.chars[index:end:2]))
                index = end
                break
        else:
            index += 1
    return source.apply_edits(edits)


def _add_multiplication_spaces_source(
    source: MappedText, protected_tokens: Sequence[str]
) -> MappedText:
    text = source.text()
    protected_positions: set[int] = set()
    for token in protected_tokens:
        if not re.search(r"\d", token):
            continue
        for match in re.finditer(re.escape(token), text):
            protected_positions.update(range(match.start(), match.end()))

    return source.apply_edits(
        source.edit(curr_index, curr_index, " ")
        for curr_index, (prev, curr) in enumerate(pairwise(source.chars), start=1)
        if prev.value.isalpha()
        and curr.value.isdigit()
        and curr_index not in protected_positions
    )


def _is_implicit_multiplication_paren(
    text: str,
    argument_start: int,
    argument_end: int,
    function_names: frozenset[str],
) -> bool:
    """
    Whether a "(" after an argument multiplies it rather than calling a function
    or grouping an exponent.

    Returns:
        True if the argument ends with a number, a closing bracket, or a name
        that isn't a function.
    """
    # An empty candidate provides no left-hand factor for implicit multiplication.
    if argument_end == argument_start:
        return False

    # Isolate the final identifier before checking its last character. This keeps
    # digit-suffixed function names such as atan2 from looking like numbers.
    name_start = argument_end
    while name_start > argument_start and (
        text[name_start - 1].isalnum() or text[name_start - 1] == "_"
    ):
        name_start -= 1
    name = _TRAILING_IDENTIFIER_PATTERN.search(text, name_start, argument_end)

    # Known functions consume the "(" as a call; all other names multiply the
    # parenthesized factor.
    if name is not None:
        return name.group(0) not in function_names

    # Known digit-suffixed functions were handled above, so a remaining digit
    # ends a numeric argument before the next implicitly multiplied factor.
    if text[argument_end - 1].isdigit():
        return True

    # A closing delimiter completes a grouped argument, making the following
    # "(" the start of a new implicitly multiplied factor.
    return text[argument_end - 1] in ")]}"


@lru_cache(maxsize=128)
def _bare_function_token_pattern(function_names: frozenset[str]) -> re.Pattern[str]:
    names = sorted(function_names, key=len, reverse=True)
    names_pattern = "|".join(map(re.escape, names))
    return re.compile(
        r"(?P<powered_function>(?<![A-Za-z_])(?:"
        + names_pattern
        + r"))\s*(?=\^|\*\*)|(?P<function>(?<![A-Za-z_])(?:"
        + names_pattern
        + r")\s+(?=[^\s(]))|(?P<token>\*+|[()\[\]{}+\-/,^%])"
    )


_POWERED_FUNCTION_EXPONENT_PATTERN = re.compile(
    r"(?:\^|\*\*)\s*(?:\(\s*(?:[1-9][0-9]*|-\s*1)\s*\)|[1-9][0-9]*|-\s*1)"
)


def _wrap_bare_function_arguments_source(
    source: MappedText, function_names: frozenset[str]
) -> MappedText:
    if not function_names:
        return source
    text = source.text()
    pattern = _bare_function_token_pattern(function_names)
    # Each "(" sorts before a ")" at the same index, which only happens for an
    # empty argument.
    insertions: list[MappedEdit] = []
    pending_arguments: dict[int, int] = {}
    pending_powered_arguments: set[int] = set()

    def wrap_pending_argument(depth: int, end: int) -> None:
        start = pending_arguments.pop(depth, None)
        pending_powered_arguments.discard(depth)
        if start is None:
            return
        argument_start = start
        while argument_start < end and text[argument_start].isspace():
            argument_start += 1
        argument_end = end
        while argument_end > argument_start and text[argument_end - 1].isspace():
            argument_end -= 1
        insertions.extend((
            source.edit(
                start,
                start,
                "(",
                anchor=min(argument_start, len(source.chars) - 1),
            ),
            source.edit(
                argument_end,
                argument_end,
                ")",
                anchor=max(argument_end - 1, argument_start),
            ),
        ))

    depth = 0
    last_function_argument_start = -1
    unary_power_sign_start = -1
    for match in pattern.finditer(text):
        if match.lastgroup == "powered_function":
            prefix_start = match.start()
            while prefix_start > 0 and (
                text[prefix_start - 1].isalnum() or text[prefix_start - 1] == "_"
            ):
                prefix_start -= 1
            if _TRAILING_IDENTIFIER_PATTERN.search(text, prefix_start, match.start()):
                continue
            if exponent := _POWERED_FUNCTION_EXPONENT_PATTERN.match(text, match.end()):
                argument_start = exponent.end()
                while argument_start < len(text) and text[argument_start].isspace():
                    argument_start += 1
                if argument_start < len(text):
                    last_function_argument_start = argument_start
                    if text[argument_start] == "(" and depth in pending_arguments:
                        pending_powered_arguments.add(depth)
            continue
        if match.lastgroup == "function":
            last_function_argument_start = match.end()
            pending_arguments.setdefault(depth, last_function_argument_start)
            continue

        token = match.group(0)
        match token:
            case "^" | "**":
                sign_start = match.end()
                while sign_start < len(text) and text[sign_start].isspace():
                    sign_start += 1
                unary_power_sign_start = (
                    sign_start
                    if sign_start < len(text) and text[sign_start] in "+-"
                    else -1
                )
            case "(" if match.start() == last_function_argument_start:
                depth += 1
            case "(" | "*":
                start = pending_arguments.get(depth)
                if start is not None:
                    argument_start = start
                    while (
                        argument_start < match.start()
                        and text[argument_start].isspace()
                    ):
                        argument_start += 1
                    argument_end = match.start()
                    while (
                        argument_end > argument_start
                        and text[argument_end - 1].isspace()
                    ):
                        argument_end -= 1
                    if token == "*" or _is_implicit_multiplication_paren(
                        text, argument_start, argument_end, function_names
                    ):
                        wrap_pending_argument(depth, argument_end)
                if token == "(":
                    depth += 1
            case "[" | "{":
                depth += 1
            case ")" | "]" | "}":
                if depth in pending_powered_arguments:
                    wrap_pending_argument(depth, match.start())
                else:
                    pending_arguments.pop(depth, None)
                depth -= 1
            case "-" if (
                match.start() == last_function_argument_start
                and not source.raw_text[
                    source.chars[match.start()].raw_offset
                ].isascii()
            ):
                pass
            case "+" | "-" if match.start() == unary_power_sign_start:
                pass
            case "+" | "-" | "/" | "," | "%":
                if depth in pending_powered_arguments:
                    wrap_pending_argument(depth, match.start())
                else:
                    pending_arguments.pop(depth, None)
            case _:
                pass

    for pending_depth in sorted(pending_powered_arguments):
        wrap_pending_argument(pending_depth, len(text))

    return source.apply_edits(
        sorted(
            insertions,
            key=lambda insertion: (insertion.start, insertion.replacement[0].value),
        )
    )


def _format_formula_editor_source(
    source: MappedText,
    variables: Sequence[str],
    custom_functions: Sequence[str],
    *,
    allow_trig_functions: bool,
    allow_sets: bool,
) -> MappedText:
    source = _delete_literal(_delete_literal(source, "{:"), ":}")
    source = _replace_editor_operators(source)
    known_tokens = _build_formula_editor_tokens(
        variables,
        custom_functions,
        allow_trig_functions=allow_trig_functions,
        allow_sets=allow_sets,
    )
    source = _merge_spaced_source(source, known_tokens)
    source = _add_multiplication_spaces_source(source, known_tokens)
    function_names = frozenset(
        greek_unicode_transform(name)
        for name in (
            get_builtin_functions(
                allow_trig_functions=allow_trig_functions,
                allow_sets=allow_sets,
                include_helpers=True,
                include_set_operators=False,
            )
            | set(custom_functions)
        )
    )
    return _wrap_bare_function_arguments_source(source, function_names)


def validate_formula_editor_function_powers(
    raw_input: str,
    function_names: frozenset[str],
    powered_function_names: frozenset[str],
) -> tuple[tuple[str, bool], ...]:
    """Check shorthand syntax when MathJSON supplies the expression value."""
    if "^" not in raw_input and "**" not in raw_input:
        return ()
    source = MappedText.from_raw_text(raw_input)
    source = source.map_chars(
        lambda _index, char: "-" if char in {"\u2212", "\u2014", "\u2015"} else char
    )
    source = _replace_editor_operators(source)
    source = _merge_spaced_source(
        source, [name for name in function_names if len(name) > 1]
    )
    tokens: list[TokenInfo] = []
    try:
        for _, token in source.tokenize():
            if token.string and not token.string.isspace():
                tokens.append(token)
    except TokenError:
        pass

    tracked_functions = (
        powered_function_names
        | frozenset(const.inverse_trig_function_names.values())
        | {"arcsin", "arccos", "arctan"}
    )
    trig_calls: list[tuple[str, bool]] = []
    for index, token in enumerate(tokens):
        if (
            token.type == NAME
            and token.string in function_names
            and token.string in tracked_functions
        ):
            trig_calls.append((token.string, False))
        if (
            token.type != NAME
            or token.string not in function_names
            or index + 1 >= len(tokens)
            or tokens[index + 1].string not in {"^", "**"}
        ):
            continue
        allowed_trig = token.string in powered_function_names
        exponent_index = index + 2
        parenthesized = (
            exponent_index < len(tokens) and tokens[exponent_index].string == "("
        )
        if parenthesized:
            exponent_index += 1
        negative = exponent_index < len(tokens) and tokens[exponent_index].string == "-"
        if negative:
            exponent_index += 1
        exponent = tokens[exponent_index] if exponent_index < len(tokens) else None
        positive = (
            not negative
            and exponent is not None
            and exponent.type == NUMBER
            and re.fullmatch(r"[1-9][0-9]*", exponent.string) is not None
        )
        inverse = (
            negative
            and exponent is not None
            and exponent.type == NUMBER
            and exponent.string == "1"
        )
        valid = positive or inverse
        next_index = exponent_index + 1
        if parenthesized:
            valid = (
                valid and next_index < len(tokens) and tokens[next_index].string == ")"
            )
            next_index += 1
        if next_index < len(tokens) and tokens[next_index].string in {"^", "**", "!"}:
            valid = False
        has_argument = next_index < len(tokens) and tokens[next_index].string not in {
            "+",
            "-",
            "*",
            "/",
            "%",
            "!",
            ")",
            "]",
            "}",
            ",",
        }
        if not allowed_trig or not valid:
            raise SymbolicInputNormalizationError(
                function_power_error_message(
                    token.string, invalid_exponent=allowed_trig
                )
            )
        if not has_argument:
            raise HasParseError(-1)
        if inverse:
            trig_calls[-1] = (token.string, True)

    return tuple(trig_calls)


def _convert_absolute_values_source(
    source: MappedText, *, allow_sets: bool
) -> MappedText:
    text = source.text()
    edits: list[MappedEdit] = []
    bar_pattern = re.compile(r"\|")
    search_from = 0
    preceding_bars: list[int] = []
    while match := _ABSOLUTE_VALUE_PATTERN.search(text, search_from):
        preceding_bars.extend(
            bar_match.start()
            for bar_match in bar_pattern.finditer(text, search_from, match.start())
        )
        content = text[match.start() + 1 : match.end() - 1]
        if allow_sets and "," in content:
            preceding_bars.append(match.start())
            search_from = match.start() + 1
            continue

        edits.extend((
            source.edit(match.start(), match.start() + 1, "abs("),
            source.edit(match.end() - 1, match.end(), ")"),
        ))
        # Parentheses let nested matches keep their original source indices.
        text = text[: match.start()] + f"({content})" + text[match.end() :]
        search_from = preceding_bars.pop() if preceding_bars else match.start()

    if not allow_sets and "|" in text:
        raise SymbolicInputNormalizationError(
            f"The absolute value bars in your answer are mismatched or ambiguous: <code>{html.escape(source.raw_text)}</code>."
        )
    return source.apply_edits(sorted(edits, key=lambda edit: edit.start))


def normalize_source(
    raw_input: str,
    *,
    allow_complex: bool,
    allow_sets: bool,
    interpret_absolute_values: bool,
    formula_editor: bool = False,
    formula_editor_latex: str | None = None,
    variables: Sequence[str] = (),
    custom_functions: Sequence[str] = (),
    allow_trig_functions: bool = True,
) -> MappedText:
    """Normalize raw text for parsing while preserving its source offsets.

    Unicode normalization, source token checks, and operator/numeric rewrites
    always run. Notation interpretation precedes the token checks. The parser
    remains responsible for AST safety, function signatures, allowed symbols,
    floats, and evaluated complex/set values.

    Parameters:
        raw_input: The original expression or submission text.
        allow_complex: Preserve imaginary-number literals instead of rewriting
            them as multiplication. This does not check whether the result is real.
        allow_sets: Normalize set-difference notation and allow set characters.
            Set constructors and operand types are checked by the parser.
        interpret_absolute_values: Convert paired bars to absolute-value calls.
            Disable for stored expressions whose bars can be Boolean operators.
        formula_editor: Decode formula-editor operators, spacing, and arguments.
        formula_editor_latex: Restore plus/minus notation when editor mode is enabled.
        variables: Variable names to preserve when decoding editor notation.
        custom_functions: Custom function names to recognize in editor notation.
        allow_trig_functions: Recognize trigonometric functions in editor notation.

    Returns:
        Normalized text mapped to the original input, ready for parser checks.

    Raises:
        SymbolicInputNormalizationError: If editor LaTeX cannot be reconciled or
            absolute-value bars are mismatched or ambiguous.
    """
    text = MappedText.from_raw_text(raw_input)
    if formula_editor and formula_editor_latex is not None:
        restored = _restore_plus_minus_source(text, formula_editor_latex)
        if restored is None:
            raise SymbolicInputNormalizationError(SYMPY_PARSE_ERROR_WITHOUT_LOCATION)
        text = restored
    text = _normalize_unicode_source(
        text, formula_editor=formula_editor, allow_sets=allow_sets
    )
    if formula_editor:
        text = _format_formula_editor_source(
            text,
            variables,
            custom_functions,
            allow_trig_functions=allow_trig_functions,
            allow_sets=allow_sets,
        )
    if interpret_absolute_values:
        text = _convert_absolute_values_source(text, allow_sets=allow_sets)
    _validate_source_tokens(text, allow_sets=allow_sets)
    text = _rewrite_operator_and_numeric_syntax(text, allow_complex=allow_complex)
    _validate_adjacent_numbers(text)
    return text
