import base64
import hashlib
import html as stdlib_html
import os

import lxml.html
import mystace
import prairielearn as pl
from text_unidecode import unidecode

ACE_MODE_DEFAULT = None
ACE_THEME_DEFAULT = None
FONT_SIZE_DEFAULT = None
SOURCE_FILE_NAME_DEFAULT = None
MIN_LINES_DEFAULT = None
MAX_LINES_DEFAULT = None
AUTO_RESIZE_DEFAULT = True
PREVIEW_DEFAULT = None
FOCUS_DEFAULT = False
DIRECTORY_DEFAULT = "."
NORMALIZE_TO_ASCII_DEFAULT = False
ALLOW_BLANK_DEFAULT = False


def get_answer_name(file_name: str) -> str:
    return "_file_editor_{}".format(hashlib.sha1(file_name.encode("utf-8")).hexdigest())


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    required_attribs = ["file-name"]
    optional_attribs = [
        "ace-mode",
        "ace-theme",
        "font-size",
        "source-file-name",
        "min-lines",
        "max-lines",
        "auto-resize",
        "preview",
        "focus",
        "directory",
        "normalize-to-ascii",
        "allow-blank",
    ]
    pl.check_attribs(element, required_attribs, optional_attribs)
    source_file_name = pl.get_string_attrib(
        element, "source-file-name", SOURCE_FILE_NAME_DEFAULT
    )

    file_name = pl.get_string_attrib(element, "file-name")
    if "_required_file_names" not in data["params"]:
        data["params"]["_required_file_names"] = []
    elif file_name in data["params"]["_required_file_names"]:
        raise ValueError("There is more than one file editor with the same file name.")
    data["params"]["_required_file_names"].append(file_name)

    if (
        source_file_name is not None
        and element.text is not None
        and not str(element.text).isspace()
    ):
        raise ValueError(
            'Existing code cannot be added inside html element when "source-file-name" attribute is used.'
        )


def render(element_html: str, data: pl.QuestionData) -> str:
    if data["ai_grading"] and data["panel"] == "submission":
        element = lxml.html.fragment_fromstring(element_html)
        file_name = pl.get_string_attrib(element, "file-name", "")
        if any(
            file["name"] == file_name
            for file in data["submitted_answers"].get("_files", [])
        ):
            return (
                f'<div data-ai-grading-file-name="{stdlib_html.escape(file_name, quote=True)}">'
                f"{stdlib_html.escape(file_name)}</div>"
            )
        return ""

    if data["panel"] != "question":
        return ""

    element = lxml.html.fragment_fromstring(element_html)
    file_name = pl.get_string_attrib(element, "file-name", "")
    answer_name = get_answer_name(file_name)
    ace_mode = pl.get_string_attrib(element, "ace-mode", ACE_MODE_DEFAULT)
    ace_theme = pl.get_string_attrib(element, "ace-theme", ACE_THEME_DEFAULT)
    font_size = pl.get_string_attrib(element, "font-size", FONT_SIZE_DEFAULT)
    uuid = pl.get_uuid()
    source_file_name = pl.get_string_attrib(
        element, "source-file-name", SOURCE_FILE_NAME_DEFAULT
    )
    directory = pl.get_string_attrib(element, "directory", DIRECTORY_DEFAULT)
    min_lines = pl.get_integer_attrib(element, "min-lines", MIN_LINES_DEFAULT)
    max_lines = pl.get_integer_attrib(element, "max-lines", MAX_LINES_DEFAULT)
    auto_resize = pl.get_boolean_attrib(element, "auto-resize", AUTO_RESIZE_DEFAULT)
    preview = pl.get_string_attrib(element, "preview", PREVIEW_DEFAULT)
    focus = pl.get_boolean_attrib(element, "focus", FOCUS_DEFAULT)

    ace_mode_path = None
    if ace_mode:
        mode_file_name = f"{ace_mode.replace('ace/mode/', 'ace/mode/mode-')}.js"
        if os.path.exists(
            os.path.join(
                data["options"]["client_files_question_path"],
                mode_file_name,
            )
        ):
            ace_mode_path = f"{data['options']['client_files_question_url'].rstrip('/')}/{mode_file_name}"
        elif os.path.exists(
            os.path.join(
                data["options"]["client_files_course_path"],
                mode_file_name,
            )
        ):
            ace_mode_path = f"{data['options']['client_files_course_url'].rstrip('/')}/{mode_file_name}"

    # stringify boolean attributes (needed when written to html_params)
    auto_resize = "true" if auto_resize else "false"
    focus = "true" if focus else "false"

    # If auto_resize is set but min_lines isn't, the height of the
    # file editor area will be set to 1 line. Thus, we need to set
    # a default of about 18 lines to match an editor window without
    # the auto resizing enabled.
    if min_lines is None and auto_resize == "true":
        min_lines = 18

    html_params = {
        "name": answer_name,
        "file_name": file_name,
        "ace_mode": ace_mode,
        "ace_mode_path": ace_mode_path,
        "ace_theme": ace_theme,
        "font_size": font_size,
        "min_lines": min_lines,
        "max_lines": max_lines,
        "auto_resize": auto_resize,
        "preview": preview,
        "editable": data["editable"],
        "uuid": uuid,
        "focus": focus,
        "question": True,
    }

    if source_file_name is not None:
        if directory == "serverFilesCourse":
            directory = data["options"]["server_files_course_path"]
        elif directory == "clientFilesCourse":
            directory = data["options"]["client_files_course_path"]
        else:
            directory = os.path.join(data["options"]["question_path"], directory)
        file_path = os.path.join(directory, source_file_name)
        with open(file_path, encoding="utf-8") as f:
            text_display = f.read()
    else:
        text_display = "" if element.text is None else str(element.text).strip()

    html_params["original_file_contents"] = base64.b64encode(
        text_display.encode("UTF-8")
    ).decode()

    submitted_files = data["submitted_answers"].get("_files", [])
    submitted_file_contents = [
        f.get("contents", None)
        for f in submitted_files
        if f.get("name", None) == file_name
    ]
    if submitted_file_contents:
        html_params["current_file_contents"] = submitted_file_contents[0]
    else:
        html_params["current_file_contents"] = html_params["original_file_contents"]

    with open("pl-file-editor.mustache", encoding="utf-8") as f:
        return mystace.render_from_template(f.read(), html_params).strip()


def parse(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    file_name = pl.get_string_attrib(element, "file-name", "")
    answer_name = get_answer_name(file_name)
    normalize_to_ascii = pl.get_boolean_attrib(
        element, "normalize-to-ascii", NORMALIZE_TO_ASCII_DEFAULT
    )
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)

    # Get submitted answer or return parse_error if it does not exist
    file_contents = data["submitted_answers"].get(answer_name, "")
    if not file_contents and not allow_blank:
        pl.add_files_format_error(data, f"No submitted answer for {file_name}")
        return

    # We will store the files in the submitted_answer["_files"] key,
    # so delete the original submitted answer format to avoid
    # duplication
    data["submitted_answers"].pop(answer_name, None)

    if normalize_to_ascii:
        try:
            decoded_contents = base64.b64decode(file_contents).decode("utf-8")
            normalized = unidecode(decoded_contents)
            file_contents = base64.b64encode(normalized.encode("UTF-8")).decode()
        except UnicodeError:
            pl.add_files_format_error(
                data, "Submitted answer is not a valid UTF-8 string."
            )

    pl.add_submitted_file(data, file_name, file_contents)


def test(element_html: str, data: pl.ElementTestData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    file_name = pl.get_string_attrib(element, "file-name", "")
    answer_name = get_answer_name(file_name)
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)
    result = data["test_type"]

    if result in {"correct", "incorrect"}:
        text_content = f"// Test {result}"
        data["raw_submitted_answers"][answer_name] = base64.b64encode(
            text_content.encode("utf-8")
        ).decode("utf-8")
    elif result == "invalid":
        if allow_blank:
            # When blank is allowed, there is no truly invalid submission, so
            # we provide valid content. The grading pipeline will treat this
            # the same as a correct submission.
            data["raw_submitted_answers"][answer_name] = base64.b64encode(
                b"// Test content (blank allowed, no invalid state)"
            ).decode("utf-8")
        else:
            data["raw_submitted_answers"][answer_name] = ""
            pl.add_files_format_error(data, f"No submitted answer for {file_name}")
