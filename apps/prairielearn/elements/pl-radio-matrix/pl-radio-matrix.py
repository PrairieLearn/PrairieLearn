import random
from typing import Any
import copy
from collections import Counter
import chevron
import lxml.html
import prairielearn as pl


ALLOW_BLANK_DEFAULT = False
ARIA_LABEL_DEFAULT = "Radio element"
BLANK_ANSWER = " "
BUILTIN_GRADING_DEFAULT = True
FIXED_OPTIONS_ORDER_DEFAULT = False
FIXED_STATEMENTS_ORDER_DEFAULT = False
HIDE_SCORE_BADGE_DEFAULT = False
SHOW_HELP_TEXT_DEFAULT = False
RADIO_MATRIX_REPEAT_HEADER_DEFAULT = ""
RADIO_MATRIX_STATEMENT_COLUMN_WIDTH = "40%"
MIN_RESPONSE_PER_OPTION_DEFAULT = None
MAX_RESPONSE_PER_OPTION_DEFAULT = None
NA_DEFAULT = None
PARTIAL_CREDIT_DEFAULT = True
RESET_BUTTON_DEFAULT = False
WEIGHT_DEFAULT = 1

PL_STATEMENT_TAG_STR = "pl-statement"
PL_OPTION_TAG_STR = "pl-option"

# Preset Options
PRESET_OPTIONS_DEFAULT = None
PRESET_OPTIONS_VARIANT_NAME_LIST = frozenset([
    "agreement-4", "agreement-5", "agreement-6", "agreement-7",
    "frequency-4", "frequency-5", "frequency-6", "frequency-7",
    "satisfaction-4", "satisfaction-5", "satisfaction-6", "satisfaction-7",
    "likelihood-4", "likelihood-5", "likelihood-6", "likelihood-7",
    "quality-4", "quality-5", "quality-6", "quality-7"
])

PRESET_OPTIONS_DEFAULT_MAP = {
    "agreement": [
        {"index": 0, "name": "Strongly Disagree", "html": "Strongly Disagree"},
        {"index": 1, "name": "Disagree", "html": "Disagree"},
        {"index": 2, "name": "Somewhat Disagree", "html": "Somewhat Disagree"},
        {"index": 3, "name": "Neutral", "html": "Neutral"},
        {"index": 4, "name": "Somewhat Agree", "html": "Somewhat Agree"},
        {"index": 5, "name": "Agree", "html": "Agree"},
        {"index": 6, "name": "Strongly Agree", "html": "Strongly Agree"} 
    ],
    "frequency": [
        {"index": 0, "name": "Never", "html": "Never"},
        {"index": 1, "name": "Rarely", "html": "Rarely"},
        {"index": 2, "name": "Infrequently", "html": "Infrequently"},
        {"index": 3, "name": "Sometimes", "html": "Sometimes"},
        {"index": 4, "name": "Frequently", "html": "Frequently"},
        {"index": 5, "name": "Often", "html": "Often"},
        {"index": 6, "name": "Always", "html": "Always"}
    ],
    "satisfaction": [
        {"index": 0, "name": "Strongly Dissatisfied", "html": "Strongly Dissatisfied"},
        {"index": 1, "name": "Dissatisfied", "html": "Dissatisfied"},
        {"index": 2, "name": "Somewhat Dissatisfied", "html": "Somewhat Dissatisfied"},
        {"index": 3, "name": "Neutral", "html": "Neutral"},
        {"index": 4, "name": "Somewhat Satisfied", "html": "Somewhat Satisfied"},
        {"index": 5, "name": "Satisfied", "html": "Satisfied"},
        {"index": 6, "name": "Strongly Satisfied", "html": "Strongly Satisfied"}
    ],
    "likelihood":[
        {"index": 0, "name": "Very Unlikely", "html": "Very Unlikely"},
        {"index": 1, "name": "Unlikely", "html": "Unlikely"},
        {"index": 2, "name": "Somewhat Unlikely", "html": "Somewhat Unlikely"},
        {"index": 3, "name": "Neutral", "html": "Neutral"},
        {"index": 4, "name": "Somewhat Likely", "html": "Somewhat Likely"},
        {"index": 5, "name": "Likely", "html": "Likely"},
        {"index": 6, "name": "Very Likely", "html": "Very Likely"}
    ],
    "quality":[
        {"index": 0, "name": "Poor", "html": "Poor"},
        {"index": 1, "name": "Inadequate", "html": "Inadequate"},
        {"index": 2, "name": "Below Average", "html": "Below Average"},
        {"index": 3, "name": "Average", "html": "Average"},
        {"index": 4, "name": "Above Average", "html": "Above Average"},
        {"index": 5, "name": "Great", "html": "Great"},
        {"index": 6, "name": "Excellent", "html": "Excellent"}
    ]}




RADIO_MATRIX_MUSTACHE_TEMPLATE_NAME = "pl-radio-matrix.mustache"


def get_form_name(
    answers_name: str, index: int) -> str:
    return f"{answers_name}-radio-{index}"

def get_student_answer(
    submitted_answers: dict[str, Any] | None, 
    form_name: str, 
    default: int = -1
) -> int:
    # Return default immediately if submitted_answers isn't a dictionary
    if not isinstance(submitted_answers, dict):
        return default

    raw_answer = submitted_answers.get(form_name, default)

    if isinstance(raw_answer, bool):
        return default

    try:
        return int(raw_answer)
    except (ValueError, TypeError):
        return default


def legal_answer(answer: int, options: list[Any]) -> bool:
    """Check that the given answer is within the range of the given counter type."""
    return -1 <= answer < len(options)

def get_radio_matrix_select_options(
    options_list: list[Any], selected_value: int
) -> list[dict[str, Any]]:
    def transform(i: int, opt: Any) -> dict[str, Any]:
        index = i
        return {
            "index": index,
            "value": opt,
            "selected": "selected" if index == selected_value else None,
        }

    return [transform(i, opt) for i, opt in enumerate(options_list)]


def build_statement_view(
    *,
    name: str,
    statement: dict[str, Any],
    row_index: int,
    options: list[Any],
    selected_answer: int,
    panel: str,
    display_score_badge: bool = False,
    correct: bool = False,
    parse_error: Any = None,
) -> dict[str, Any]:
    """Build the template data for one statement in the requested panel."""
    statement_view = {
        "statement_name": get_form_name(name, statement["key"]),
        "statement_id": pl.get_uuid(),
        "html": statement["html"].strip(),
        "statement_options": get_radio_matrix_select_options(
            options, selected_answer
        ),
        "is_even_row": row_index % 2 == 0,
    }

    if panel in ("question", "submission"):
        statement_view.update(
            {
                "display_score_badge": display_score_badge,
                "correct": correct,
                "parse_error": parse_error,
            }
        )

    return statement_view

def build_radio_matrix_list(element: lxml.html.HtmlElement, data: pl.QuestionData) -> list[dict[str, Any]]:
    name = pl.get_string_attrib(element, "answers-name")
    submitted_answers = data["submitted_answers"]
    builtin_grading = pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT)
    hide_score_badge = pl.get_boolean_attrib(
        element, "hide-score-badge", HIDE_SCORE_BADGE_DEFAULT
    )
    display_statements, display_options = data["params"].get(name, ([], []))

    repeat_header_col_count_list = parse_repeat_header_str_to_list(pl.get_string_attrib(element, "repeat-header", RADIO_MATRIX_REPEAT_HEADER_DEFAULT))

    if len(repeat_header_col_count_list) == 0:
        repeat_header_col_count_list.append(len(display_statements))

    correct_answer_list = []
    display_score_badge = False

    if data['panel'] == "question":
        partial_score = data["partial_scores"].get(name, {"score": None})
        score = partial_score.get("score", None)
        display_score_badge = score is not None and not hide_score_badge  
    elif data["panel"] == "answer":
        correct_answer_list = data["correct_answers"].get(name, [])
    elif data["panel"] == "submission":
        correct_answer_list = data["correct_answers"].get(name, [])
        partial_score = data["partial_scores"].get(name, {"score": None})
        score = partial_score.get("score", None)
        display_score_badge = score is not None 


    radio_matrix_list = []
    curr_matrix_statement_list = []
    table_group_i = 0
    for statement_i, statement in enumerate(display_statements):
        form_name = get_form_name(name, statement["key"] )
        statement_html = {}
        if data['panel'] == "question":
            form_name = get_form_name(name, statement["key"] )
            student_answer = get_student_answer(submitted_answers,form_name)
            if builtin_grading:
                correct_answer = data["correct_answers"][name][statement_i]
            else:
                correct_answer =None

            parse_error = data["format_errors"].get(form_name, None)

            statement_html = build_statement_view(
                name=name,
                statement=statement,
                row_index=len(curr_matrix_statement_list),
                options=display_options,
                selected_answer=student_answer,
                panel="question",
                display_score_badge=display_score_badge,
                correct=(
                    display_score_badge
                    and correct_answer is not None
                    and student_answer == correct_answer
                ),
                parse_error=parse_error,
            )
        elif data['panel'] == "answer":
            # Set correct answer for the statement (builtin-grading should be True at this point)
            correct_answer = correct_answer_list[statement_i]

            statement_html = build_statement_view(
                name=name,
                statement=statement,
                row_index=len(curr_matrix_statement_list),
                options=display_options,
                selected_answer=correct_answer,
                panel="answer",
            )
        
        elif data['panel'] == "submission":
            student_answer = get_student_answer(submitted_answers,form_name)

            if builtin_grading:
                correct_answer = correct_answer_list[statement_i]
            else:
                correct_answer = None

            parse_error = data["format_errors"].get(form_name, None)


            statement_html = build_statement_view(
                name=name,
                statement=statement,
                row_index=len(curr_matrix_statement_list),
                options=display_options,
                selected_answer=student_answer,
                panel="submission",
                display_score_badge=display_score_badge,
                correct=(
                    display_score_badge
                    and correct_answer is not None
                    and student_answer == correct_answer
                ),
                parse_error=parse_error,
            )

        if len(curr_matrix_statement_list) == repeat_header_col_count_list[table_group_i]:
                radio_matrix_list.append(
                    {
                        "radio_matrix_name": f"{name}-radio-matrix-{len(radio_matrix_list)}",
                        "statement_list": curr_matrix_statement_list
                    }
                )
                table_group_i = (table_group_i + 1) % len(repeat_header_col_count_list)
                curr_matrix_statement_list = []

        curr_matrix_statement_list.append(statement_html)

    radio_matrix_list.append(
        {   
            "radio_matrix_name": f"{name}-radio-matrix-{len(radio_matrix_list)}",
            "statement_list": curr_matrix_statement_list
        }
    )


    return radio_matrix_list


def categorize_matches(
    element: lxml.html.HtmlElement,
) -> tuple[list[dict[str, int | str]], list[dict[str, int | str]]]:
    options = {}
    statements = []
    index = 0

    preset_option = pl.get_string_attrib(element, "preset-options", PRESET_OPTIONS_DEFAULT)
    preset_option = preset_option.strip() if preset_option is not None else None

    if not (preset_option is None) and not (preset_option in PRESET_OPTIONS_VARIANT_NAME_LIST):
        raise ValueError(
            f"\"{preset_option}\" is not a valid `preset-options` variant."
        )

    # Sort the elements so that pl-options come first.
    children = element[:]
    children.sort(key=lambda child: child.tag)

    def make_option(name: str, html: str) -> dict[str, int | str]:
        nonlocal index
        option = {"index": index, "name": name, "html": html}
        index += 1
        return option

    for child in children:
        if child.tag == PL_OPTION_TAG_STR:

            if not (preset_option is None):
                raise ValueError(
                    'Note that `preset-options` attribute and `pl-options` tags are  mutually exclusive. Providing both of them will throw an error.'
                )

            pl.check_attribs(child, required_attribs=[], optional_attribs=["name"])
            child_html = pl.inner_html(child)
            option_name = pl.get_string_attrib(child, "name", child_html)


            option = make_option(option_name, child_html)
            options[option_name] = option

        elif child.tag == PL_STATEMENT_TAG_STR:
            builtin_grading = pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT)
            if builtin_grading:
                pl.check_attribs(child, required_attribs=["match"], optional_attribs=[])
                child_html = pl.inner_html(child)
                match_name = pl.get_string_attrib(child, "match")
                if match_name not in options:
                    new_option = make_option(match_name, match_name)
                    options[match_name] = new_option

                # A statement object has: the name attribute of the correct matching option; and
                # the html content.
                statement = {"match": match_name, "html": child_html}
                statements.append(statement)
            else:
                pl.check_attribs(child, required_attribs=[], optional_attribs=[])
                child_html = pl.inner_html(child)
 
                statement = { "html": child_html}
                statements.append(statement)

    if preset_option is None:
        return list(options.values()), statements
    else:
        delimiter_idx = preset_option.find("-")
        preset_option_list = []
        if delimiter_idx != -1:
            preset_option_name = preset_option[ :delimiter_idx]
            preset_option_size = 0
            try:
                preset_option_size = int(preset_option[delimiter_idx+1:])
            except (ValueError, TypeError):
                raise ValueError(
                'Preset option size must be an integer. '
                ) 
            if preset_option_size < 4 or preset_option_size > 7:
                raise ValueError(
                'Preset option size must be an integer between 4 and 7 inclusive. '
                ) 
            if preset_option_name in PRESET_OPTIONS_DEFAULT_MAP:
                preset_option_list = copy.deepcopy(PRESET_OPTIONS_DEFAULT_MAP[preset_option_name])
                if preset_option_size == 6:
                    preset_option_list = [
                        {"index": i, "name": item["name"], "html": item["html"] }
                        for i, item in enumerate(item for item in preset_option_list if item["index"]!=3)
                    ]
                elif preset_option_size == 5:
                    preset_option_list = [
                        {"index": i, "name": item["name"], "html": item["html"] }
                        for i, item in enumerate(item for item in preset_option_list if item["index"]!=2 and item["index"]!=4)
                    ]
                elif preset_option_size == 4:
                    preset_option_list = [
                        {"index": i, "name": item["name"], "html": item["html"] }
                        for i, item in enumerate(item for item in preset_option_list if item["index"]!=2 and item["index"]!=3 and item["index"]!=4)
                    ]
             
        preset_option_list.sort(key=lambda key: key["index"])
        return preset_option_list, statements

    

def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)

    required_attribs = ["answers-name"]
    optional_attribs = [
        "allow-blank",
        "aria-label",
        "builtin-grading",
        "fixed-options-order",
        "fixed-order",
        "hide-score-badge",
        "min-response-per-option",
        "max-response-per-option",
        "not-applicable",
        "number-options",
        "number-statements",
        "partial-credit",
        "preset-options",
        "repeat-header",
        "reset-button",
        "show-help-text",
        "statement-column-width",
        "weight",
    ]
    pl.check_attribs(element, required_attribs, optional_attribs)
    name = pl.get_string_attrib(element, "answers-name")
    pl.check_answers_names(data, name)

    builtin_grading = pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT)
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)
    hide_score_badge = pl.get_boolean_attrib(
        element, "hide-score-badge", HIDE_SCORE_BADGE_DEFAULT
    )
    preset_option = pl.get_string_attrib(element, "preset-options", PRESET_OPTIONS_DEFAULT)
    min_response_per_option = pl.get_integer_attrib(
            element, "min-response-per-option", MIN_RESPONSE_PER_OPTION_DEFAULT
        )
    max_response_per_option = pl.get_integer_attrib(
            element, "max-response-per-option", MAX_RESPONSE_PER_OPTION_DEFAULT
        )

    if not builtin_grading:
        if pl.has_attrib(element, "weight"):
            raise ValueError(
                '"weight" should not be set when builtin-grading is false.'
            )
        if pl.has_attrib(element, "hide-score-badge"):
            raise ValueError(
                '"hide-score-badge" should not be set when builtin-grading is false.'
            )

        for child in element:
            if child.tag == PL_STATEMENT_TAG_STR:
                if pl.has_attrib(child, "match"):
                    raise ValueError(
                        f'"match" on {child.tag} should not be set when builtin-grading is false.'
                    )
    else:
        if preset_option is not None:
            raise ValueError("builtin-grading must be explicitly set to false to enable preset-options")

    options, statements = categorize_matches(element)

    if len(options) ==0:
        raise ValueError("number of provided options is 0, unable to generate a radio matrix")

    if len(statements) == 0:
        raise ValueError("number of provided statements is 0, unable to generate a radio matrix")

    # Choose and randomize the options and statements. Each can be in a fixed order.
    fixed_statements_order = pl.get_boolean_attrib(
        element, "fixed-order", FIXED_STATEMENTS_ORDER_DEFAULT
    )
    fixed_options_order = FIXED_OPTIONS_ORDER_DEFAULT
    if preset_option is not None:
        fixed_options_order = True
    else:
        fixed_options_order = pl.get_boolean_attrib(
            element, "fixed-options-order", FIXED_OPTIONS_ORDER_DEFAULT
        )

    number_statements = pl.get_integer_attrib(
        element, "number-statements", len(statements)
    )
    number_options = pl.get_integer_attrib(element, "number-options", len(options))
    nota = pl.get_boolean_attrib(element, "not-applicable", NA_DEFAULT)
    if number_statements < 1:
        raise ValueError("number-statements must be greater than or equal to 1. ")
    if number_options < 1:
        raise ValueError("number-options must be greater than or equal to 1. ")
    
    has_limit = min_response_per_option is not None or max_response_per_option is not None

    if (number_statements != len(statements) or number_options != len(options)) and has_limit:
        raise ValueError("number-options or number-statements are incompatible with min-response-per-option or max-response-per-option. A randomly generated question may not satisfy min or max constraints.")
    
    if preset_option is not None and number_options != len(options):
        raise ValueError("number-options is not supported with preset-options. Please adjust the number of options in preset-options.  ")

    if fixed_statements_order:
        if number_statements < len(statements):
            # Take a random sampling, but maintain the original order of the statements.
            indices = random.sample(range(len(statements)), number_statements)
            statements = [statements[i] for i in sorted(indices)]
        # Otherwise, just use all the statements as-is.
    # Shuffle or sample the statements.
    elif number_statements < len(statements):
        statements = random.sample(statements, number_statements)
    else:
        random.shuffle(statements)

    # Organize the list of options to use.
    # First, select all the options associated with the chosen statements.
    needed_options = []
    distractors = []
    if builtin_grading:
        needed_options_keys = {s["match"] for s in statements}
        needed_options, distractors = pl.partition(
            options, lambda opt: opt["name"] in needed_options_keys
        )
    else:
        needed_options = options


    if len(needed_options) < number_options:
        # The limit is set above the # of options needed to match the chosen statements.
        # Add distractor options; and None of the Above if needed.
        more_needed = number_options - len(needed_options)
        if more_needed >= len(distractors):
            # Use all options, both correct and distractors.
            needed_options = options
            # Add NOTA if that's still not enough.
            if more_needed > len(distractors):
                if nota is False:
                    raise ValueError("There are not enough options for this radio matrix, please enable not available option or increase number of options. ")
                nota = True
        else:
            # Add a sample of the distractors.
            distractor_sample = random.sample(distractors, more_needed)
            needed_options_keys = needed_options_keys.union({
                o["name"] for o in distractor_sample
            })
            needed_options = [o for o in options if o["name"] in needed_options_keys]
        options = needed_options
        if not fixed_options_order:
            random.shuffle(options)
        

    elif len(needed_options) > number_options:
        # The limit is set below the # of options needed.
        # Add None of the Above to compensate.

        if fixed_options_order:
            # Take a random sampling, but maintain the original order of the options.
            indices = random.sample(range(len(needed_options)), number_options)
            options = [needed_options[i] for i in sorted(indices)]
        else:
            options = random.sample(needed_options, number_options)
        if nota is False:
            raise ValueError("There are not enough options for this radio matrix, please enable not available option or increase number of options. ")
        nota = True
        
    else:
        # The number of needed options matches the total options.
        options = needed_options
        if not fixed_options_order:
            random.shuffle(options)
        

    if nota:
        options.append({
            "index": len(options),
            "name": "__nota__",
            "html": "Not Applicable",
        })

    

    # Build the options to display to the student.
    chosen_option_names = []
    display_options = []
    for option_index, opt in enumerate(options):
        keyed_option = {
            "key": opt["name"],
            "html": opt["html"],
            "option_id": f"option-{option_index}",
        }
        display_options.append(keyed_option)
        chosen_option_names.append(opt["name"])

     # Build the statements to display to the student.
    display_statements = []
    if builtin_grading:
        correct_matches = []
        for i, statement in enumerate(statements):
            if nota and statement["match"] not in chosen_option_names:
                match_index = len(options) - 1
            else:
                match_index = chosen_option_names.index(statement["match"])
            keyed_statement = {
                "key": str(i),
                "html": statement["html"],
                "match": statement["match"],
            }
            

            display_statements.append(keyed_statement)
            correct_matches.append(match_index)

        data["params"][name] = (display_statements, display_options)
        data["correct_answers"][name] = correct_matches
    else:
        for i, statement in enumerate(statements):
            keyed_statement = {
                "key": str(i),
                "html": statement["html"],
            }
            display_statements.append(keyed_statement)

        data["params"][name] = (display_statements, display_options)
        data["correct_answers"][name] = None
    
    if len(display_options) ==1:
        raise ValueError("Only 1 option is displayed, please consider reframing the question")

    radio_solvability_error = ""
    
    if min_response_per_option is not None and max_response_per_option is not None and min_response_per_option > max_response_per_option:
        radio_solvability_error += "The minimum number of columns specified must be equal or lower to the maximum number of columns. "
    

    if min_response_per_option is not None:
        if min_response_per_option < 1:
            radio_solvability_error += "The minimum number of columns specified should be 1 or above. "
        if allow_blank:
            radio_solvability_error += "Please set allow-blank = false to enable minimum response per option. "
        if min_response_per_option * len(options) > len(statements):
            radio_solvability_error += "The question is not solvable since the minimum option required is too high. "
        if builtin_grading:
            correct_ans_option_count = {}
            for opt in display_options:
                correct_ans_option_count[opt["key"]] = 0
            for stmt in display_statements:
                if stmt["match"] in correct_ans_option_count:
                    correct_ans_option_count[stmt["match"]] += 1
                elif nota and stmt["match"] not in correct_ans_option_count:
                    correct_ans_option_count["__nota__"] += 1
            min_selected_option = min(correct_ans_option_count.values())
            if min_selected_option < min_response_per_option:
                radio_solvability_error += "The question is not solvable since some options have correct count below the minumum needed. "


    if max_response_per_option is not None:
        if max_response_per_option < 1:
            radio_solvability_error += "The maximum number of columns specified should be 1 or above. "
        if max_response_per_option * len(options) < len(statements) and not allow_blank:
            radio_solvability_error += "The question is not solvable since the maximum options required is too low. "
        if builtin_grading:
            correct_counts = Counter(correct_matches)
            max_answer_count = max(correct_counts.values())
            if max_answer_count > max_response_per_option:
                radio_solvability_error += "The question is not solvable since the maximum correct options are higher than the maximum options required. "
           
    
    if radio_solvability_error != "":
        raise ValueError(radio_solvability_error)




def parse(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)

    display_statements, display_options = data["params"][name]
    submitted_answers = data["submitted_answers"]

    for i in range(len(display_statements)):
        expected_html_name = get_form_name(name, i)
        try:
            submitted_answer_val = submitted_answers[expected_html_name]
            student_answer = None
            if submitted_answer_val is None:
                student_answer = -1
            else:
                student_answer = int(submitted_answer_val)
        except (ValueError, TypeError):
            # This could happen if the not parsable.
            data["format_errors"][expected_html_name] = (
                "The submitted answer is not a legal option."
            )
            continue
        except KeyError:
            # Unselected radio buttons are omitted from the submitted form data.
            if allow_blank:
                student_answer = -1
            else:
                data["format_errors"][expected_html_name] = "No answer was submitted."
                continue

        # A blank is a valid submission from the HTML, but causes a format error.
        if student_answer == -1 and not allow_blank:
            data["format_errors"][expected_html_name] = (
                "The submitted answer was left blank."
            )
        elif not legal_answer(student_answer, display_options ):
            data["format_errors"][expected_html_name] = (
                "The submitted answer is invalid."
            )


    min_response_per_option = pl.get_integer_attrib(
        element, "min-response-per-option", MIN_RESPONSE_PER_OPTION_DEFAULT
    )
    max_response_per_option = pl.get_integer_attrib(
        element, "max-response-per-option", MAX_RESPONSE_PER_OPTION_DEFAULT
    )
    if min_response_per_option is not None or max_response_per_option is not None :
        column_counts = [0] * len(display_options)
        for i in range(len(display_statements)):
            form_name = get_form_name(name, i)
            answer = get_student_answer(submitted_answers,form_name)
            if 0 <= answer < len(column_counts) and form_name not in data["format_errors"]:
                column_counts[answer] += 1
        
        for count in column_counts:
            if min_response_per_option is not None and count < min_response_per_option:
                for i in range(len(display_statements)):
                    form_name = get_form_name(name, i)
                    if min_response_per_option ==1:
                        data["format_errors"].setdefault(
                            form_name ,
                            f"At least {min_response_per_option} response must select each option.",
                        )
                    else:
                        data["format_errors"].setdefault(
                            form_name ,
                            f"At least {min_response_per_option} responses must select each option.",
                        )
            elif max_response_per_option is not None and count > max_response_per_option:
                for i in range(len(display_statements)):
                    form_name = get_form_name(name, i)
                    if max_response_per_option ==1:
                        data["format_errors"].setdefault(
                            form_name  ,
                            f"At most {max_response_per_option} response can be selected each option.",
                        )
                    else:
                        data["format_errors"].setdefault(
                            form_name  ,
                            f"At most {max_response_per_option} responses can be selected each option.",
                        )


                            


def parse_repeat_header_str_to_list(repeat_header_str: str) -> list[int]:
    repeat_header_col_count_str_list = repeat_header_str.split(',')
    ans_col_count_list = []
    for repeat_header_col_count_str in repeat_header_col_count_str_list:

        # Trim whitespace and ignore empty entry
        repeat_header_col_count_str_trimmed = repeat_header_col_count_str.strip()

        if (len(repeat_header_col_count_str_trimmed) == 0):
            continue

        try:
            repeat_header_col_count_str_trimmed_int =int(repeat_header_col_count_str_trimmed)
        except ValueError:
            raise ValueError(f'pl radio matrix display "repeat-header" column number must be an integer, got: {repeat_header_col_count_str} in {repeat_header_str}') from None
        if repeat_header_col_count_str_trimmed_int < 1:
            raise ValueError(f'pl radio matrix display "repeat-header" column number must be a positive integer greater than or equal to 1, got: {repeat_header_col_count_str} in {repeat_header_str}')
        ans_col_count_list.append(repeat_header_col_count_str_trimmed_int)

    return ans_col_count_list
            

def render(element_html: str, data: pl.QuestionData) -> str:
    element = lxml.html.fragment_fromstring(element_html)
    aria_label = pl.get_string_attrib(element, "aria-label", ARIA_LABEL_DEFAULT)
    show_help_text = pl.get_boolean_attrib(element, "show-help-text", SHOW_HELP_TEXT_DEFAULT)
    partial_credit = pl.get_boolean_attrib(
        element, "partial-credit", PARTIAL_CREDIT_DEFAULT
    )
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)
    max_response_per_option = pl.get_integer_attrib(
        element, "max-response-per-option", MAX_RESPONSE_PER_OPTION_DEFAULT
    )
    min_response_per_option = pl.get_integer_attrib(
            element, "min-response-per-option", MIN_RESPONSE_PER_OPTION_DEFAULT
        )


    name = pl.get_string_attrib(element, "answers-name")
    display_statements, display_options = data["params"].get(name, ([], []))
    
    builtin_grading = pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT)
    submitted_answers = data["submitted_answers"]
    repeat_header_col_count_list = parse_repeat_header_str_to_list(pl.get_string_attrib(element, "repeat-header", RADIO_MATRIX_REPEAT_HEADER_DEFAULT))

    if len(repeat_header_col_count_list) == 0:
        repeat_header_col_count_list.append(len(display_statements))

    statement_column_width_str = pl.get_string_attrib(element, "statement-column-width", RADIO_MATRIX_STATEMENT_COLUMN_WIDTH)

    hide_score_badge = pl.get_boolean_attrib(
        element, "hide-score-badge", HIDE_SCORE_BADGE_DEFAULT
    )

    html = ""
    format_instructions = ""
    allow_blank_instruction = (
        "(You may leave this completely blank. If you choose not to, follow the next formatting instructions for your inputs.)"
        if allow_blank and min_response_per_option is None
        else ""
    )
    format_instructions += allow_blank_instruction
    with open(RADIO_MATRIX_MUSTACHE_TEMPLATE_NAME, "r", encoding="utf-8") as f:
        template = f.read()
    

    if data['panel'] == "question":
        partial_score = data["partial_scores"].get(name, {"score": None})
        score = partial_score.get("score", None)

        radio_matrix_list = build_radio_matrix_list(element,data)

        # Help Button Text Handling Section
        grading_text = ""
        if builtin_grading:
            if partial_credit: 
                grading_text = (
                    format_instructions
                    + "You will receive credit per radio selected, and feedback on which radios are filled out correctly."
                )
            else:
                grading_text = (
                    format_instructions
                    + "You will receive feedback on which radio are correct, but no partial credit unless the entire question is filled correctly."
                )
        else:
            grading_text = (
                    format_instructions
                    + "Grading will not be performed by the builtin autograder. "
                )
        info_params = {"format": True, "grading_text": grading_text}
        info = chevron.render(template, info_params).strip()
        max_options_warning_statement = ""
        if max_response_per_option is not None and max_response_per_option> 1:
            max_options_warning_statement = f"Each option can be selected at most {max_response_per_option} times"
        elif max_response_per_option is not None and max_response_per_option == 1:
            max_options_warning_statement = f"Each option can be selected at most {max_response_per_option} time"

        html_params: dict[str, str | bool | float | list[Any]] = {
            "aria_label": aria_label,
            "question": True,
            "name": name,
            "radio_matrix_list": radio_matrix_list,
            "statement-column-width": statement_column_width_str,
            "options": display_options,
            "editable": data["editable"],
            "uuid": pl.get_uuid(),
            "builtin-grading": builtin_grading,
            "reset_button": pl.get_boolean_attrib(element, "reset-button", RESET_BUTTON_DEFAULT),
            "info": info,
            "show_help_text": show_help_text,
            "max_response_per_option": max_response_per_option,
            "has_max_response_per_option": max_response_per_option is not None,
            "max_options_warning_statement": max_options_warning_statement
        }

        if score is not None:
            score_type, score_value = pl.determine_score_params(score)
            html_params[score_type] = score_value

        with open(RADIO_MATRIX_MUSTACHE_TEMPLATE_NAME, encoding="utf-8") as f:
            html = chevron.render(f, html_params).strip()

    elif data["panel"] == "answer":
        if not builtin_grading:
            return ""
        radio_matrix_list = build_radio_matrix_list(element,data)

        html_params = {
            "answer": True,
            "aria_label": aria_label,
            "radio_matrix_list": radio_matrix_list,
            "statement-column-width": statement_column_width_str,
            "options": display_options,
            "editable":False,
            "name": name
        }

        with open(RADIO_MATRIX_MUSTACHE_TEMPLATE_NAME, encoding="utf-8") as f:
            html = chevron.render(f, html_params).strip()
    
    elif data["panel"] == "submission":
        parse_error = data["format_errors"].get(name, None)
        if parse_error is not None:
            return ""
        partial_score = data["partial_scores"].get(name, {"score": None})
        score = partial_score.get("score", None)
        radio_matrix_list = build_radio_matrix_list(element,data)

        html_params = {
            "aria_label": aria_label,
            "submission": True,
            "submission_id": f"pl-radio-matrix-submission-{pl.get_uuid()}",
            "radio_matrix_list": radio_matrix_list,
            "statement-column-width": statement_column_width_str,
            "options": display_options,
            "display_score_badge": score is not None,
            "builtin-grading": builtin_grading,
            "name": name
        }

        if html_params["display_score_badge"] and score is not None:
            score_type, score_value = pl.determine_score_params(score)
            html_params[score_type] = score_value

        with open(RADIO_MATRIX_MUSTACHE_TEMPLATE_NAME, encoding="utf-8") as f:
            html = chevron.render(f, html_params).strip()
    return html


    

def grade(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")
    if not pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT):
        return
    weight = pl.get_integer_attrib(element, "weight", WEIGHT_DEFAULT)
    partial_credit = pl.get_boolean_attrib(
        element, "partial-credit", PARTIAL_CREDIT_DEFAULT
    )
    display_statements, _ = data["params"][name]
    number_statements = len(display_statements)

    submitted_answers = data["submitted_answers"]
    correct_answers = data["correct_answers"].get(name, [])

    # Count the number of answers that are correct.
    num_correct = 0
    for i in range(number_statements):
        expected_html_name = get_form_name(name, i)
        student_answer = get_student_answer(submitted_answers,expected_html_name)
        correct_answer = correct_answers[i]
        if student_answer == correct_answer:
            num_correct += 1

    score = 0
    if not partial_credit and num_correct == number_statements:
        score = 1
    elif partial_credit:
        # EDC grading
        score = num_correct / number_statements
    data["partial_scores"][name] = {"score": score, "weight": weight}

def test(element_html: str, data: pl.ElementTestData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")
    weight = pl.get_integer_attrib(element, "weight", WEIGHT_DEFAULT)
    display_statements, display_options = data["params"][name]
    display_option_count = len(display_options)
    correct_answers = data["correct_answers"].get(name, [])
    min_response_per_option = pl.get_integer_attrib(
            element, "min-response-per-option", MIN_RESPONSE_PER_OPTION_DEFAULT
        )
    max_response_per_option = pl.get_integer_attrib(
            element, "max-response-per-option", MAX_RESPONSE_PER_OPTION_DEFAULT
        )
    
    has_limit = min_response_per_option is not None or max_response_per_option is not None 

    result = data["test_type"]

    # If the author disables builtin-grading, we want to start randomly picking an option
    if not pl.get_boolean_attrib(element, "builtin-grading", BUILTIN_GRADING_DEFAULT):
        # Still test that valid and invalid submissions are handled correctly

        if result in {"correct", "incorrect"}:
            if not has_limit:
                for i in range(len(display_statements)):
                    expected_html_name = get_form_name(name, i)
                    data["raw_submitted_answers"][expected_html_name] = random.randint(0, display_option_count - 1)
            else:
                statement_count = len(display_statements)
                minimum = min_response_per_option or 0
                maximum = max_response_per_option if max_response_per_option is not None else statement_count
                remaining = min(statement_count, maximum * display_option_count)
                answers = [-1] * (statement_count - remaining)
                # statements that must be left blank
                # prepare() catches unsolveable matrix so we can assume
                # blank is allowed here
                # if all statements must be filled,
                # then answers is empty
                options = list(range(display_option_count))
                random.shuffle(options)
                for i, option in enumerate(options):
                    options_left = display_option_count - i - 1
                    # Leave enough responses and capacity for the remaining options.
                    count = random.randint(
                        max(minimum, remaining - maximum * options_left),
                        min(maximum, remaining - minimum * options_left),
                    )
                    answers.extend([option] * count)
                    remaining -= count
                random.shuffle(answers)
                # at the end, answers is guarenteed to have the same size as display_statements
                for i, answer in enumerate(answers):
                    data["raw_submitted_answers"][get_form_name(name, i)] = answer
        elif result == "invalid":
            for i in range(len(display_statements)):
                expected_html_name = get_form_name(name, i)
                data["raw_submitted_answers"][expected_html_name] = "invalid"
                data["format_errors"][expected_html_name] = "INVALID choice"
    
        return
    else:
        if result == "correct":
            for i in range(len(correct_answers)):
                expected_html_name = get_form_name(name, i)
                correct_answer = correct_answers[i]
                data["raw_submitted_answers"][expected_html_name] = correct_answer
            data["partial_scores"][name] = {"score": 1, "weight": weight}
        elif result == "incorrect":
            incorrect_answers = []
            if has_limit:
                # Rotating all labels together preserves the per-option count bounds.
                offset = random.randrange(1, display_option_count)
                incorrect_answers = [(answer + offset) % display_option_count for answer in correct_answers]
            else:
                incorrect_answers = [select_incorrect_answer(display_option_count, answer) for answer in correct_answers]
            for i, incorrect_answer in enumerate(incorrect_answers):
                data["raw_submitted_answers"][get_form_name(name, i)] = incorrect_answer
            data["partial_scores"][name] = {"score": 0, "weight": weight}
        elif result == "invalid":
            for i in range(len(correct_answers)):
                expected_html_name = get_form_name(name, i)
                data["raw_submitted_answers"][expected_html_name] = "invalid"
                data["format_errors"][expected_html_name] = "INVALID choice"
            data["partial_scores"][name] = {"score": 0, "weight": weight}

def select_incorrect_answer(n:int, i:int) -> int:
    # return an incorrect answer
    # n is the length of display options 
    # i is the correct answer
    x = random.randrange(n - 1)
    return x + 1 if x >= i else x
