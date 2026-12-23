import base64
import copy
import json
import math
import random
import re
import string
from collections.abc import Iterable
from typing import Any, Literal, NotRequired, TypedDict, cast

import chevron
import lxml.html
import prairielearn as pl
from pl_sketch_grading import grade_submission
from prairielearn.question_utils import PartialScore
from sketchresponse.grader_lib.fit_curve import fitCurve
from sketchresponse.types import (
    SketchCanvasSize,
    SketchDrawing,
    SketchGradeableData,
    SketchGrader,
    SketchItem,
    SketchTag,
    SketchTool,
)
from sketchresponse.utils import format_drawing, parse_function_string


class _AxesLabel(TypedDict):
    value: str
    dx: int
    dy: int


class _AxesLabelColors(TypedDict):
    xaxisLabel: str
    yaxisLabel: str


class _AxesLabelFontSize(TypedDict):
    xaxisLabel: int
    yaxisLabel: int


class AxesPlugin(TypedDict):
    name: Literal["axes"]
    xaxisLabel: _AxesLabel
    yaxisLabel: _AxesLabel
    colors: _AxesLabelColors
    fontSize: _AxesLabelFontSize


class SketchGroup(TypedDict):
    name: Literal["group"]
    id: str
    label: str
    plugins: list[SketchTool]


class OverlayTool(SketchTool):
    overlay: bool


ToolbarPlugin = SketchTool | AxesPlugin | SketchGroup | OverlayTool

# lines are list[dict[str, float]], spline/freeform/polyline are list[list[dict[str, float]]]
DrawingData = list[Any]


class SketchClientConfig(TypedDict):
    width: int
    height: int
    xrange: list[float]
    yrange: list[float]
    xscale: str
    yscale: str
    enforceBounds: bool
    safetyBuffer: int
    coordinates: str
    plugins: list[ToolbarPlugin]
    initialstate: dict[str, DrawingData]
    readonly: NotRequired[bool]


class SketchAnswerParams(TypedDict):
    plugins: list[ToolbarPlugin]
    tool_data: dict[str, SketchTool]
    initial_state: dict[str, DrawingData]
    solution_state: dict[str, DrawingData]
    ranges: SketchCanvasSize
    graders: list[SketchGrader]
    config: SketchClientConfig


WEIGHT_DEFAULT = 1
XRANGE_DEFAULT = "-5,5"
YRANGE_DEFAULT = "-5,5"
X_AXIS_LABEL_DEFAULT = "x"
Y_AXIS_LABEL_DEFAULT = "y"
X_LABEL_GAP_DEFAULT = 10
X_LABEL_INSET_DEFAULT = 10
Y_LABEL_GAP_DEFAULT = 10
Y_LABEL_INSET_DEFAULT = 20
WIDTH_DEFAULT = 800
HEIGHT_DEFAULT = 450
ENFORCE_BOUNDS_DEFAULT = False
READ_ONLY_DEFAULT = False
OVERLAY_SOLUTION_DEFAULT = True
ALLOW_BLANK_DEFAULT = False
TAG_DEFAULTS: SketchTag = {
    "mathjax": True,
    "xoffset": 5,
    "yoffset": -5,
    "align": "start",
    "position": "start",
}


def prepare(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    required_attribs = ["answers-name"]
    optional_attribs = [
        "weight",
        "x-range",
        "y-range",
        "x-axis-label",
        "y-axis-label",
        "x-label-gap",
        "x-label-inset",
        "y-label-gap",
        "y-label-inset",
        "width",
        "height",
        "enforce-bounds",
        "read-only",
        "overlay-solution",
        "allow-blank",
    ]
    pl.check_attribs(element, required_attribs, optional_attribs)

    name = pl.get_string_attrib(element, "answers-name")
    pl.check_answers_names(data, name)

    read_only = pl.get_boolean_attrib(element, "read-only", READ_ONLY_DEFAULT)

    # Just validate this is actually boolean - we don't need the value here
    pl.get_boolean_attrib(element, "overlay-solution", OVERLAY_SOLUTION_DEFAULT)

    toolbar: list[ToolbarPlugin] = []  # List of tools as it will be sent to the client
    tool_data: dict[
        str, SketchTool
    ] = {}  # ID-based lookup table for tools that is used internally
    tool_groups: dict[str, list[SketchTool]] = {}

    # First pass on nested tags to get tool definitions
    # We will do grading criteria and initials later since these tags reference the tool IDs
    for html_tag in element:
        if html_tag.tag == "pl-sketch-tool":
            tool = _check_tool(html_tag)
            tool_data[tool["id"]] = tool

            # Some post-processing to sort tools into groups if desired
            group = tool["group"]
            if group is None:
                toolbar.append(tool)
            elif group not in tool_groups:
                tool_groups[group] = [tool]
                group_formatted: SketchGroup = {
                    "name": "group",
                    "id": group,
                    "label": group,
                    "plugins": tool_groups[group],
                }
                toolbar.append(group_formatted)
            else:
                tool_groups[group].append(tool)

    # Add default tool if no tools have been specified
    if len(tool_data) == 0:
        fd: SketchTool = {
            "name": "freeform",
            "id": "fd",
            "label": "Function f(x)",
            "color": "blue",
            "readonly": False,
            "helper": False,
            "limit": None,
            "group": None,
            "dashStyle": None,
            "directionConstraint": None,
            "lengthConstraint": None,
            "size": None,
            "hollow": None,
            "opacity": None,
            "closed": None,
            "fillColor": None,
            "arrowHead": None,
        }
        tool_data["fd"] = fd
        toolbar.append(fd)

    # Add axes/grid for the canvas (technically a "tool" on the client side)
    axes_plugins: AxesPlugin = {
        "name": "axes",
        "xaxisLabel": {
            "value": pl.get_string_attrib(
                element, "x-axis-label", X_AXIS_LABEL_DEFAULT
            ),
            "dx": pl.get_integer_attrib(
                element, "x-label-inset", X_LABEL_INSET_DEFAULT
            ),
            "dy": pl.get_integer_attrib(element, "x-label-gap", X_LABEL_GAP_DEFAULT),
        },
        "yaxisLabel": {
            "value": pl.get_string_attrib(
                element, "y-axis-label", Y_AXIS_LABEL_DEFAULT
            ),
            "dx": pl.get_integer_attrib(element, "y-label-gap", Y_LABEL_GAP_DEFAULT),
            "dy": pl.get_integer_attrib(
                element, "y-label-inset", Y_LABEL_INSET_DEFAULT
            ),
        },
        "colors": {"xaxisLabel": "blue", "yaxisLabel": "blue"},
        "fontSize": {"xaxisLabel": 14, "yaxisLabel": 14},
    }
    toolbar.insert(0, axes_plugins)

    # Check maximum width of toolbar
    num_tools = len([
        tool_id
        for tool_id in tool_data
        if not tool_data[tool_id]["readonly"]
        and not tool_data[tool_id]["helper"]
        and not tool_data[tool_id]["group"]
    ])
    num_tools += sum(
        any(not tool["readonly"] for tool in tools) for tools in tool_groups.values()
    )
    if num_tools > 7:
        raise ValueError(
            "A maximum of 7 tool icons is supported in a sketching canvas toolbar. Consider using groups to reduce the number of toolbar icons."
        )

    min_width = 240 + 70 * num_tools
    if read_only:
        min_width = 240

    width = pl.get_integer_attrib(element, "width", WIDTH_DEFAULT)
    if width > 900:
        raise ValueError(
            "The width of the sketching canvas must be less than or equal to 900 pixels to avoid display issues."
        )
    if width < min_width:
        raise ValueError(
            "width must be at least "
            + str(min_width)
            + " pixels to avoid display issues. Note that this value is based on the number of tool icons in the toolbar."
        )
    height = pl.get_integer_attrib(element, "height", HEIGHT_DEFAULT)

    x_range = _split_range(
        pl.get_string_attrib(element, "x-range", XRANGE_DEFAULT), None, None
    )
    y_range = _split_range(
        pl.get_string_attrib(element, "y-range", YRANGE_DEFAULT), None, None
    )

    ranges_config = _prepare_ranges(x_range, y_range, width, height)

    enforce_bounds = pl.get_boolean_attrib(
        element, "enforce-bounds", ENFORCE_BOUNDS_DEFAULT
    )

    # Validate and set graders, initial and solution values
    graders: list[SketchGrader] = []
    initials: list[SketchDrawing] = []
    solutions: list[SketchDrawing] = []

    for html_tag in element:
        if html_tag.tag == "pl-sketch-grade":
            grader = _check_grader(html_tag, tool_data, ranges_config)
            graders.append(grader)
        elif html_tag.tag == "pl-sketch-initial":
            initial = _check_drawing(html_tag, tool_data, ranges_config)
            if initial.get("tag") and not (
                read_only or tool_data[initial["toolid"]]["readonly"]
            ):
                raise ValueError(
                    "A label on pl-sketch-initial requires a read-only tool or canvas. "
                    'Set read-only="true" on the tool or pl-sketch element.'
                )
            initials.append(initial)
        elif html_tag.tag == "pl-sketch-solution":
            solution = _check_drawing(html_tag, tool_data, ranges_config)
            solutions.append(solution)

    # Here we convert the data format into the client side representation that is grouped by tool
    initial_ids = {initial["toolid"] for initial in initials}
    initial_state: dict[str, DrawingData] = {
        initial_id: format_drawing(initials, tool_data[initial_id], ranges_config)
        for initial_id in initial_ids
    }

    # Repeating the same process for solution data, which effectively becomes the initial state of the answer panel
    solution_ids = {solution["toolid"] for solution in solutions}
    solution_state: dict[str, DrawingData] = {
        solution_id: format_drawing(solutions, tool_data[solution_id], ranges_config)
        for solution_id in solution_ids
    }

    client_config: SketchClientConfig = {
        "width": ranges_config["width"],
        "height": ranges_config["height"],
        "xrange": [
            ranges_config["x_start"],
            ranges_config["x_end"],
        ],
        "yrange": [
            ranges_config["y_start"],
            ranges_config["y_end"],
        ],
        "xscale": "linear",
        "yscale": "linear",
        "enforceBounds": enforce_bounds,
        "safetyBuffer": 10,
        "coordinates": "cartesian",
        "plugins": toolbar,
        "initialstate": initial_state,
    }

    # Saving all processed data into a dictionary
    params: SketchAnswerParams = {
        "plugins": toolbar,
        "tool_data": tool_data,
        "initial_state": initial_state,
        "solution_state": solution_state,
        "ranges": ranges_config,
        "graders": graders,
        "config": client_config,
    }
    data["params"][name] = params


def _split_range(
    xrange: str, default_start: float | None, default_end: float | None
) -> list[float]:
    """
    Convert a range specified as a string with empty placeholders into a float list (e.g., "-5,5" -> [-5, 5],
      ",5" -> [default_start, 5], "0.1," -> [0.1, default_end]). This function is also used to validate
      the raw string inputs, so it is intentionally verbose. Ranges must be sorted. If default_start or
      default_end are None, both ends of the range are required.

    Returns:
        A list of exactly 2 floating point numbers that represent the start and end of the range.

    Raises:
        ValueError: If the range is ill-formatted or otherwise invalid
    """
    result = []
    for x in xrange.split(","):
        if x.strip() == "":
            result.append(None)
        else:
            result.append(float(x))
    if len(result) != 2:
        if default_start is None:
            raise ValueError(
                f"Invalid range: {xrange}. Ranges must contain two values separated by a comma."
            )
        raise ValueError(
            f"Invalid range: {xrange}. Ranges must contain two values (or empty placeholders) separated by a comma."
        )
    if result[0] is None:
        result[0] = default_start
    if result[1] is None:
        result[1] = default_end
    if result[0] is None or result[1] is None:
        raise ValueError(
            f"Invalid range: {xrange}. No empty range placeholders are allowed for canvas ranges."
        )
    if result[0] >= result[1]:
        raise ValueError(
            f"Invalid range: {xrange}. Ranges must be ordered from low to high numbers and within the canvas bounds."
        )
    return result


def _prepare_ranges(
    x_range: list[float], y_range: list[float], width: int, height: int
) -> SketchCanvasSize:
    """Set up a dictionary with the canvas ranges and dimensions.

    Returns:
        A SketchCanvasSize dictionary based on the provided parameters
    """
    # Add 10 pixel margin around the canvas for better usability when drawing close to the edges
    xscale = (x_range[1] - x_range[0]) / (width - 20)
    x_range[0] -= 10 * xscale
    x_range[1] += 10 * xscale

    yscale = (y_range[1] - y_range[0]) / (height - 20)
    y_range[0] -= 10 * yscale
    y_range[1] += 10 * yscale

    ranges_config: SketchCanvasSize = {
        "x_start": x_range[0],
        "x_end": x_range[1],
        "y_start": y_range[0],
        "y_end": y_range[1],
        "width": width,
        "height": height,
    }
    return ranges_config


def _check_tool(tool_tag: lxml.html.HtmlElement) -> SketchTool:
    """
    Check that a sketching tool tag is valid (similar to PL element tag validation, but accounting for the
    many different attributes for each tool type).

    Returns:
        The sketching tool converted into a typed dictionary

    Raises:
        ValueError: If data in the tag is invalid
    """
    # Common list of optional tool attribs
    optional_attribs = [
        "label",
        "limit",
        "color",
        "helper",
        "read-only",
        "group",
        "label-offset",
    ]

    # check that required parameters are there for all
    tool_type = pl.get_string_attrib(tool_tag, "type").strip()
    tool_id = pl.get_string_attrib(tool_tag, "id").strip()
    defaults = {}
    defaults["readonly"] = False
    defaults["helper"] = False
    defaults["limit"] = None
    defaults["group"] = None
    match tool_type:
        case "free-draw":
            defaults["name"] = "freeform"
            defaults["label"] = "Function f(x)"
            defaults["color"] = "blue"
        case "point":
            optional_attribs.extend([
                "size",
                "hollow",
            ])
            defaults["name"] = "point"
            defaults["label"] = "Point"
            defaults["color"] = "black"
            defaults["size"] = 15
            defaults["hollow"] = False
        case "spline":
            defaults["name"] = "spline"
            defaults["label"] = "Function f(x)"
            defaults["color"] = "purple"
        case "polyline":
            optional_attribs.extend(["dash-style"])
            defaults["name"] = "polyline"
            defaults["label"] = "Function f(x)"
            defaults["color"] = "orange"
            defaults["fillColor"] = "none"
            defaults["opacity"] = 1
            defaults["closed"] = False
        case "polygon":
            optional_attribs.extend(["dash-style", "opacity", "fill-color"])
            defaults["name"] = "polyline"
            defaults["label"] = "Polygon"
            defaults["color"] = "mediumseagreen"
            defaults["fillColor"] = "mediumseagreen"
            defaults["opacity"] = 0.5
            defaults["closed"] = True
        case "line":
            optional_attribs.extend([
                "dash-style",
                "direction-constraint",
                "length-constraint",
                "arrowhead",
            ])
            defaults["name"] = "line-segment"
            defaults["label"] = "Line"
            defaults["color"] = "red"
            defaults["dashStyle"] = "solid"
            defaults["directionConstraint"] = None
            defaults["lengthConstraint"] = 0
            defaults["arrowHead"] = 0
        case "horizontal-line":
            optional_attribs.append("dash-style")
            defaults["name"] = "horizontal-line"
            defaults["label"] = "Horizontal Line"
            defaults["color"] = "dimgray"
            defaults["dashStyle"] = "dashdotted"
        case "vertical-line":
            optional_attribs.append("dash-style")
            defaults["name"] = "vertical-line"
            defaults["label"] = "Vertical Line"
            defaults["color"] = "dimgray"
            defaults["dashStyle"] = "dashdotted"
        case _:
            raise ValueError("Invalid tool type used: " + tool_type)

    pl.check_attribs(tool_tag, ["type", "id"], optional_attribs)

    tool_params: SketchTool = {
        "name": defaults["name"],
        "id": tool_id,
        "label": pl.get_string_attrib(tool_tag, "label", defaults["label"]),
        "color": pl.get_string_attrib(tool_tag, "color", defaults["color"]),
        "readonly": pl.get_boolean_attrib(tool_tag, "read-only", defaults["readonly"]),
        "helper": pl.get_boolean_attrib(tool_tag, "helper", defaults["helper"]),
        "limit": pl.get_integer_attrib(tool_tag, "limit", defaults["limit"]),
        "group": pl.get_string_attrib(tool_tag, "group", defaults["group"]),
        "dashStyle": pl.get_string_attrib(
            tool_tag, "dash-style", defaults.get("dashStyle")
        ),
        "directionConstraint": pl.get_string_attrib(
            tool_tag, "direction-constraint", defaults.get("directionConstraint")
        ),
        "lengthConstraint": pl.get_float_attrib(
            tool_tag, "length-constraint", defaults.get("lengthConstraint")
        ),
        "size": pl.get_integer_attrib(tool_tag, "size", defaults.get("size")),
        "hollow": pl.get_boolean_attrib(tool_tag, "hollow", defaults.get("hollow")),
        "opacity": pl.get_float_attrib(tool_tag, "opacity", defaults.get("opacity")),
        "fillColor": pl.get_string_attrib(
            tool_tag, "fill-color", defaults.get("fillColor")
        ),
        "arrowHead": pl.get_integer_attrib(
            tool_tag, "arrowhead", defaults.get("arrowHead")
        ),
        "closed": defaults.get("closed"),
    }

    label_offset = pl.get_string_attrib(tool_tag, "label-offset", None)
    if label_offset is not None:
        try:
            xoffset, yoffset = (float(value) for value in label_offset.split(","))
            if not (math.isfinite(xoffset) and math.isfinite(yoffset)):
                raise ValueError("Offsets must be finite")
        except ValueError as err:
            raise ValueError(
                f'Invalid label-offset "{label_offset}". Expected two finite numbers separated by a comma.'
            ) from err
        tool_params["tag"] = {"xoffset": xoffset, "yoffset": yoffset}

    if tool_params["readonly"] and tool_params["helper"]:
        raise ValueError('A tool cannot be set to be both a "helper" and "read-only".')
    if tool_params["limit"] is not None and tool_params["limit"] < 1:
        raise ValueError("A tool cannot have a limit of less than 1.")
    if tool_params["dashStyle"] and tool_params["dashStyle"] not in {
        "solid",
        "dashed",
        "longdashed",
        "dotted",
        "dashdotted",
    }:
        raise ValueError(
            f'A tool cannot have a dash-style "{tool_params["dashStyle"]}"'
        )
    if tool_params["directionConstraint"] and tool_params[
        "directionConstraint"
    ] not in {
        "horizontal",
        "vertical",
        "none",
    }:
        raise ValueError(
            f'A tool cannot have a directional constraint "{tool_params["directionConstraint"]}"'
        )
    if tool_params["opacity"] and (
        tool_params["opacity"] < 0 or tool_params["opacity"] > 1
    ):
        raise ValueError("A tool cannot have an opacity outside the range [0,1].")
    if tool_params["lengthConstraint"] and tool_params["lengthConstraint"] < 0:
        raise ValueError("A tool cannot have a negative length constraint.")
    if tool_params["arrowHead"] and tool_params["arrowHead"] < 0:
        raise ValueError("A tool cannot have a negative arrowhead size.")
    return tool_params


def _check_grader(
    grader_tag: lxml.html.HtmlElement,
    tool_data: dict[str, SketchTool],
    ranges: SketchCanvasSize,
) -> SketchGrader:
    """
    Check that a sketch grading criterion tag is valid (similar to PL element tag validation, but accounting for
    the many different attributes for each grading criterion).

    Returns:
        The grading criterion converted into a typed dictionary

    Raises:
        ValueError: If data in the tag is invalid
    """
    # Common list of optional grader attribs
    optional_attribs = [
        "tool-id",
        "tolerance",
        "weight",
        "stage",
        "feedback",
        "debug",
    ]
    grader_type = pl.get_string_attrib(grader_tag, "type").strip()
    grader_tools = pl.get_string_attrib(grader_tag, "tool-id")
    tools: list[SketchTool] = []
    for tool_raw in grader_tools.split(","):
        tool = tool_raw.strip()
        if tool in tool_data:
            tools.append(tool_data[tool])
        else:
            raise ValueError(f"Invalid tool id: {tool}")
    if len(tools) == 0:
        raise ValueError(
            "Each grading criterion must have at least one tool id associated with it."
        )

    defaults = {}
    defaults["weight"] = 1
    defaults["stage"] = 0
    defaults["debug"] = False

    match grader_type:
        case "count":
            optional_attribs.extend([
                "mode",
                "x-range",
                "count",
            ])
            mode_attrib = pl.get_string_attrib(grader_tag, "mode", None)
            count_attrib = pl.get_integer_attrib(grader_tag, "count", None)
            if count_attrib is None:
                raise ValueError(
                    'The "count" attribute is required to use the "count" grading criterion.'
                )
            if mode_attrib is not None and mode_attrib not in [
                "exact",
                "at-least",
                "at-most",
            ]:
                raise ValueError(
                    'The "mode" attribute of the "count" grading criterion must be "exact", "at-least", or "at-most".'
                )
            defaults["tolerance"] = 15
        case (
            "defined-in"
            | "undefined-in"
            | "monot-increasing"
            | "monot-decreasing"
            | "concave-up"
            | "concave-down"
        ):
            optional_attribs.append("x-range")
            for tool in tools:
                if tool["name"] == "horizontal-line":
                    raise ValueError(
                        f'The "{grader_type}" grading criterion does not support the horizontal line tool.'
                    )
                if tool["name"] == "point" and grader_type != "undefined-in":
                    raise ValueError(
                        f'The "{grader_type}" grading criterion does not support the point tool.'
                    )
                if grader_type not in {"defined-in", "undefined-in"} and (
                    tool["name"] == "polyline" and tool["closed"]
                ):
                    raise ValueError(
                        f'The "{grader_type}" grading criterion does not support the polygon tool.'
                    )
                if grader_type != "undefined-in" and tool["name"] == "vertical-line":
                    raise ValueError(
                        f'The "{grader_type}" grading criterion does not support the polygon or vertical line tools.'
                    )

            if grader_type.startswith("concave"):
                defaults["tolerance"] = 10
            elif grader_type.startswith("monot"):
                defaults["tolerance"] = 5
            else:
                defaults["tolerance"] = 20
        case "match":
            optional_attribs.extend([
                "x",
                "y",
                "endpoint",
            ])
            x_attrib = pl.get_float_attrib(grader_tag, "x", None)
            y_attrib = pl.get_float_attrib(grader_tag, "y", None)
            endpoint_attrib = pl.get_string_attrib(grader_tag, "endpoint", None)
            defaults["tolerance"] = 15

            for tool in tools:
                if tool["name"] == "horizontal-line" and y_attrib is None:
                    raise ValueError(
                        'The "y" attribute is required to use the "match" grading criterion for horizontal lines.'
                    )
                if tool["name"] == "vertical-line" and x_attrib is None:
                    raise ValueError(
                        'The "x" attribute is required to use the "match" grading criterion for vertical lines.'
                    )
                if x_attrib is None and y_attrib is None:
                    raise ValueError(
                        'Either the "x" or the "y" attribute is required to use the "match" grading criterion.'
                    )
                if endpoint_attrib is not None:
                    if tool["name"] != "line-segment":
                        raise ValueError(
                            'The "endpoint" attribute of the "match" grading criterion can only be used for lines.'
                        )
                    if endpoint_attrib not in ["start", "end", "either"]:
                        raise ValueError(
                            'The "endpoint" attribute of the "match" grading criterion must be "start", "end", or "either".'
                        )
        case "match-function":
            optional_attribs.extend([
                "function",
                "xy-flip",
                "allow-undefined",
                "x-range",
                "y-range",
            ])
            if pl.get_boolean_attrib(grader_tag, "xy-flip", False):
                _split_range(
                    pl.get_string_attrib(grader_tag, "y-range", ","),
                    ranges["y_start"],
                    ranges["y_end"],
                )
            else:
                _split_range(
                    pl.get_string_attrib(grader_tag, "x-range", ","),
                    ranges["x_start"],
                    ranges["x_end"],
                )
            parse_function_string(pl.get_string_attrib(grader_tag, "function"))
            for tool in tools:
                if (
                    tool["name"] == "line-segment"
                    or tool["name"] == "horizontal-line"
                    or tool["name"] == "vertical-line"
                    or (tool["name"] == "polyline" and tool["closed"])
                ):
                    raise ValueError(
                        'The "match-function" grading criterion does not support the line, polygon, or horizontal/vertical line tools.'
                    )
            pl.get_boolean_attrib(grader_tag, "allow-undefined", False)
            defaults["tolerance"] = 15
        case "less-than" | "greater-than":
            optional_attribs.extend([
                "y",
                "function",
                "xy-flip",
                "allow-undefined",
                "x-range",
                "y-range",
            ])
            y_attrib = pl.get_float_attrib(grader_tag, "y", None)
            fun_attrib = pl.get_string_attrib(grader_tag, "function", None)
            if (y_attrib is None and fun_attrib is None) or (
                y_attrib is not None and fun_attrib is not None
            ):
                raise ValueError(
                    f'For the "{grader_type}" grading criterion, exactly one of the attributes "y" and "function" must be set.'
                )
            if fun_attrib is not None:
                parse_function_string(fun_attrib)
            for tool in tools:
                if tool["name"] == "vertical-line":
                    raise ValueError(
                        f'The "{grader_type}" grading criterion does not support the vertical line tool.'
                    )
            pl.get_boolean_attrib(grader_tag, "allow-undefined", False)
            defaults["tolerance"] = 15
        case _:
            raise ValueError("Invalid grader type used: " + grader_type)

    pl.check_attribs(grader_tag, ["type", "tool-id"], optional_attribs)

    tool_params: SketchGrader = {
        "type": grader_type,
        "toolid": tools,
        "weight": pl.get_integer_attrib(grader_tag, "weight", defaults["weight"]),
        "stage": pl.get_integer_attrib(grader_tag, "stage", defaults["stage"]),
        "tolerance": pl.get_integer_attrib(
            grader_tag, "tolerance", int(defaults.get("tolerance", 15))
        ),
        "debug": pl.get_boolean_attrib(grader_tag, "debug", defaults["debug"]),
        "feedback": pl.get_string_attrib(grader_tag, "feedback", None),
        "x": pl.get_float_attrib(grader_tag, "x", None),
        "y": pl.get_float_attrib(grader_tag, "y", None),
        "xrange": _split_range(
            pl.get_string_attrib(grader_tag, "x-range", ","),
            ranges["x_start"],
            ranges["x_end"],
        ),
        "yrange": _split_range(
            pl.get_string_attrib(grader_tag, "y-range", ","),
            ranges["y_start"],
            ranges["y_end"],
        ),
        "endpoint": pl.get_string_attrib(grader_tag, "endpoint", None),
        "count": pl.get_integer_attrib(grader_tag, "count", None),
        "fun": pl.get_string_attrib(grader_tag, "function", None),
        "xyflip": pl.get_boolean_attrib(grader_tag, "xy-flip", None),
        "mode": pl.get_string_attrib(grader_tag, "mode", None),
        "allowundefined": pl.get_boolean_attrib(grader_tag, "allow-undefined", None),
    }

    return tool_params


def _check_drawing(
    drawing_tag: lxml.html.HtmlElement,
    tool_data: dict[str, SketchTool],
    ranges: SketchCanvasSize,
) -> SketchDrawing:
    """
    Checks that a sketch drawing tag (initial or solution) is valid (similar to PL element tag validation, but
    accounting for the many different attributes for each drawing that is referenced by the tag).

    Returns:
        The drawing data converted into a typed dictionary

    Raises:
        ValueError: If data in the tag is invalid
    """
    # check that toolid parameter there for all
    drawing_tool = pl.get_string_attrib(drawing_tag, "tool-id")
    drawing_coords = pl.get_string_attrib(drawing_tag, "coordinates", None)
    drawing_fun = pl.get_string_attrib(drawing_tag, "function", None)
    drawing_xrange = _split_range(
        pl.get_string_attrib(drawing_tag, "x-range", ","),
        ranges["x_start"],
        ranges["x_end"],
    )

    if drawing_tool not in tool_data:
        raise ValueError(f'Drawing tool "{drawing_tool}" is not a valid tool ID.')

    if (drawing_coords is None and drawing_fun is None) or (
        drawing_coords is not None and drawing_fun is not None
    ):
        raise ValueError(
            'Each initial drawing element needs either a "coordinates" or a "function" attribute.'
        )

    if drawing_coords is not None:
        coords = _parse_drawing_coordinates(
            drawing_coords, tool_data[drawing_tool]["name"]
        )
    else:
        coords = []

    match tool_data[drawing_tool]["name"]:
        case "horizontal-line" | "vertical-line":
            if len(coords) != 1:
                raise ValueError(
                    "Drawings for horizontal/vertical tools need exactly one coordinate."
                )
        case "point":
            if len(coords) != 2:
                raise ValueError(
                    "Drawings for points need exactly one coordinate pair."
                )
        case "line-segment":
            if len(coords) != 4:
                raise ValueError(
                    "Drawings for lines need exactly two coordinate pairs."
                )
        case "polyline":
            if len(coords) < 4 or len(coords) % 2 != 0:
                raise ValueError(
                    "Drawings for lines with multiple segments need at least two coordinate pairs."
                )
        case "spline" | "freeform":
            if drawing_fun is not None:
                parse_function_string(drawing_fun)
            elif len(coords) < 4 or len(coords) % 2 != 0:
                raise ValueError(
                    "Drawings for lines with multiple segments need at least two coordinate pairs."
                )
        case _:
            raise ValueError(f'Unknown tool type "{tool_data[drawing_tool]["name"]}"')

    drawing: SketchDrawing = {
        "toolid": drawing_tool,
        "coordinates": coords,
        "fun": drawing_fun,
        "xrange": drawing_xrange,
    }
    label = pl.get_string_attrib(drawing_tag, "label", "")
    if label:
        drawing["tag"] = label
    return drawing


def _parse_drawing_coordinates(drawing_coords: str, tool_name: str) -> list[float]:
    # Simple case for horizontal and vertical lines where we just need one coordinate value
    if tool_name in {"horizontal-line", "vertical-line"}:
        try:
            return [float(drawing_coords.strip())]
        except ValueError as err:
            raise ValueError(
                f'Invalid coordinate "{drawing_coords}". Drawings for {tool_name} tools need exactly one numeric coordinate.'
            ) from err

    # For other tools, we expect a list of coordinate pairs in the format "(x,y),(x,y),..."
    # We build two regexes based on the same pattern here: one for validation and one for extracting coordinate pairs
    coordinate_pattern = r"\s*\([^(),]+,[^(),]+\)\s*"
    coordinate_regex = re.compile(coordinate_pattern)
    comma_separated_pairs_regex = re.compile(
        rf"^{coordinate_pattern}(,{coordinate_pattern})*$"
    )
    if not comma_separated_pairs_regex.match(drawing_coords):
        raise ValueError(
            f'Invalid coordinate "{drawing_coords}". Drawings for {tool_name} tools need parenthesis-wrapped, comma-separated coordinate pairs.'
        )

    pairs = coordinate_regex.findall(drawing_coords)

    coords: list[float] = []
    for pair in pairs:
        x_str, y_str = pair.strip()[1:-1].split(",")
        coords.extend([float(x_str.strip()), float(y_str.strip())])
    return coords


def _has_tags(drawings: DrawingData) -> bool:
    for drawing in drawings:
        if isinstance(drawing, list):
            if drawing and drawing[0].get("tag"):
                return True
        elif drawing.get("tag"):
            return True
    return False


def _configure_display_tags(
    plugins: Iterable[ToolbarPlugin],
    state: dict[str, DrawingData],
    instructor_tools: set[str],
) -> None:
    for plugin in plugins:
        if plugin["name"] == "group":
            _configure_display_tags(
                cast(SketchGroup, plugin)["plugins"], state, instructor_tools
            )
        elif plugin["name"] != "axes":
            tool = cast(SketchTool, plugin)
            if tool["id"] in instructor_tools and _has_tags(state.get(tool["id"], [])):
                tool["tag"] = {**TAG_DEFAULTS, **tool.get("tag", {})}
            else:
                # A solution's tag presentation must not enable default tags on
                # the student's original editable tool.
                tool.pop("tag", None)


def _display_plugins(
    plugins: list[ToolbarPlugin], read_only: bool
) -> list[ToolbarPlugin]:
    displayed: list[ToolbarPlugin] = []
    for plugin in plugins:
        if plugin["name"] == "group":
            group = cast(SketchGroup, plugin)
            editable = []
            for tool in group["plugins"]:
                if read_only or tool["readonly"]:
                    tool["readonly"] = True
                    displayed.append(tool)
                else:
                    editable.append(tool)
            if editable:
                group["plugins"] = editable
                displayed.append(group)
        else:
            if read_only and plugin["name"] != "axes":
                cast(SketchTool, plugin)["readonly"] = True
            displayed.append(plugin)
    return displayed


def _display_config(
    params: SketchAnswerParams,
    submitted_state: dict[str, DrawingData] | None,
    *,
    panel: str,
    read_only: bool,
    editable: bool,
    show_overlay: bool,
) -> tuple[SketchClientConfig, bool]:
    config: SketchClientConfig = copy.deepcopy(params["config"])
    references = {
        tool_id: params["initial_state"].get(tool_id, [])
        for tool_id, tool in params["tool_data"].items()
        if read_only or tool["readonly"]
    }
    solution = params["solution_state"]
    instructor_tools = set(references)
    if panel == "answer":
        state = {tool_id: drawings.copy() for tool_id, drawings in references.items()}
        for tool_id, drawings in solution.items():
            state.setdefault(tool_id, []).extend(drawings)
        instructor_tools.update(solution)
    else:
        state = {
            **(params["initial_state"] if submitted_state is None else submitted_state),
            **references,
        }
    config["initialstate"] = copy.deepcopy(state)
    config["readonly"] = read_only or panel != "question" or not editable
    config["plugins"] = _display_plugins(config["plugins"], config["readonly"])

    overlay_displayed = panel != "answer" and show_overlay and bool(solution)
    if overlay_displayed:
        occupied_ids = set(params["tool_data"])
        for tool_id, drawings in solution.items():
            overlay_tool = cast(
                OverlayTool, copy.deepcopy(params["tool_data"][tool_id])
            )
            overlay_id = f"{tool_id}-solution-overlay"
            suffix = 2
            while overlay_id in occupied_ids:
                overlay_id = f"{tool_id}-solution-overlay-{suffix}"
                suffix += 1
            occupied_ids.add(overlay_id)
            overlay_tool["id"] = overlay_id
            overlay_tool["readonly"] = True
            overlay_tool["overlay"] = True
            config["plugins"].insert(1, overlay_tool)
            config["initialstate"][overlay_id] = copy.deepcopy(drawings)
            instructor_tools.add(overlay_id)

    _configure_display_tags(config["plugins"], config["initialstate"], instructor_tools)
    return config, overlay_displayed


def render(element_html: str, data: pl.QuestionData) -> str:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")

    params: SketchAnswerParams = data["params"][name]
    submitted_state: dict[str, DrawingData] | None = None

    format_error = data["format_errors"].get(name)
    submission = data["raw_submitted_answers"].get(
        name + "-sketchresponse-submission", None
    )
    if submission:
        try:
            submission_parsed = json.loads(base64.b64decode(submission).decode("utf-8"))
            # Editable drawings come from the saved submission; the display
            # builder restores fixed references from the instructor's state.
            state = submission_parsed["data"]
            if not isinstance(state, dict):
                raise TypeError("Drawing state must be an object")
            submitted_state = state
        except Exception:
            submission = None
            format_error = (
                "Invalid or corrupted submission data received from SketchResponse."
            )

    read_only = pl.get_boolean_attrib(element, "read-only", READ_ONLY_DEFAULT)
    overlay_solution = pl.get_boolean_attrib(
        element, "overlay-solution", OVERLAY_SOLUTION_DEFAULT
    )

    config, overlay_displayed = _display_config(
        params,
        submitted_state,
        panel=data["panel"],
        read_only=read_only,
        editable=data["editable"],
        show_overlay=overlay_solution and data["correct_answer_shown"],
    )

    scored = False
    score = None
    feedback = None
    score_class = None
    score_icon = None
    alert_class = None
    if name in data["partial_scores"]:
        scored = True
        score = data["partial_scores"][name]["score"]
        if score is not None:
            score = round(float(score) * 100)
        feedback = data["partial_scores"][name].get("feedback", "")

        if score == 100:
            score_class = alert_class = "success"
            score_icon = "fa-check-circle"
        elif score == 0:
            score_class = alert_class = "danger"
            score_icon = "fa-times-circle"
        else:
            score_class = alert_class = "warning"

    # Print views may show the same answer more than once, so DOM IDs must differ.
    # The question panel's form name must match the answer key used for grading.
    random_id = "".join(random.choice(string.ascii_lowercase) for _ in range(15))

    scoring_params = {
        "scored": scored,
        "score": score,
        "feedback": feedback,
        "score_class": score_class,
        "score_icon": score_icon,
        "alert_class": alert_class,
        "format_error": format_error,
        "read_only": read_only,
    }

    html_params: dict[str, Any]
    if data["panel"] == "question":
        html_params = {"id": random_id, "submission_name": name, **scoring_params}
        if read_only or not data["editable"]:
            config["readonly"] = True
        elif submission:
            # Draft capture reads the form without triggering the canvas's submit handler.
            html_params["submission"] = submission
    elif data["panel"] == "submission":
        html_params = {"id": random_id, "submission_name": random_id, **scoring_params}
    elif params["solution_state"]:  # answer panel (has a solution)
        html_params = {"id": random_id, "submission_name": random_id, "read_only": True}
    else:  # answer panel (no solution to display)
        html_params = {"no_answer": True}

    if not html_params.get("no_answer"):
        html_params["config"] = base64.b64encode(
            json.dumps(config).encode("utf-8")
        ).decode("utf-8")
        html_params["overlay_solution"] = json.dumps(overlay_displayed)

    with open("pl-sketch.mustache") as f:
        return chevron.render(f, html_params).strip()


def parse(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")

    # check if the question is marked as read-only
    read_only = pl.get_boolean_attrib(element, "read-only", False)
    # if it's read-only, skip grading
    if read_only:
        return

    submission = data["raw_submitted_answers"].get(
        name + "-sketchresponse-submission", None
    )
    if submission:
        try:
            submission_parsed = json.loads(base64.b64decode(submission).decode("utf-8"))
            gradeable = submission_parsed["gradeable"]

            # Validate the submission data format here to avoid type or key errors later on
            if not isinstance(gradeable, dict):
                raise TypeError("gradeable must be a dictionary")
            for tool_id, items in gradeable.items():
                if not isinstance(items, list):
                    raise TypeError(f"gradeable[{tool_id}] must be a list")
                for idx, item in enumerate(items):
                    if not isinstance(item, dict):
                        raise TypeError(
                            f"gradeable[{tool_id}][{idx}] must be a dictionary"
                        )
                    has_spline = "spline" in item
                    has_point = "point" in item
                    if not has_spline and not has_point:
                        raise ValueError(
                            f"gradeable[{tool_id}][{idx}] must have either 'spline' or 'point' key"
                        )
                    if has_spline:
                        if not isinstance(item["spline"], list):
                            raise TypeError(
                                f"gradeable[{tool_id}][{idx}]['spline'] must be a list"
                            )
                        for j, coord in enumerate(item["spline"]):
                            if not isinstance(coord, list) or len(coord) != 2:
                                raise TypeError(
                                    f"gradeable[{tool_id}][{idx}]['spline'][{j}] must be a [x, y] pair"
                                )
                            if not all(isinstance(c, (int, float)) for c in coord):
                                raise TypeError(
                                    f"gradeable[{tool_id}][{idx}]['spline'][{j}] must contain numeric values"
                                )
                    if has_point:
                        if (
                            not isinstance(item["point"], list)
                            or len(item["point"]) != 2
                        ):
                            raise TypeError(
                                f"gradeable[{tool_id}][{idx}]['point'] must be a [x, y] pair"
                            )
                        if not all(isinstance(c, (int, float)) for c in item["point"]):
                            raise TypeError(
                                f"gradeable[{tool_id}][{idx}]['point'] must contain numeric values"
                            )
        except Exception as err:
            data["format_errors"][name] = f"Invalid or corrupted submission data: {err}"
            return
    else:
        data["format_errors"][name] = "No graph has been submitted."
        return

    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)
    if not allow_blank:
        params: SketchAnswerParams = data["params"][name]
        effective_gradeable = {**gradeable, **_fixed_gradeable(params)}
        if not any(effective_gradeable.values()):
            data["format_errors"][name] = "Graph is blank."
            return

    # validate that polygons have <= 30 vertices
    # validate that editable spline-type objects with the same toolid don't overlap each other more than 5 px
    # TODO: Consider moving the second check into the grader since it might be useful to make it configurable for
    # each grading criterion. Arguably, drawing a non-function when a function is requested is an incorrect answer
    # and does not need to be flagged as invalid.
    spline_based_tool_names = ["freeform", "spline", "polyline"]
    params: SketchAnswerParams = data["params"][name]
    tool_data = params["tool_data"]

    # we don't want to check overlap if the graph is flipped for f(y) grading
    no_overlap_check = []
    for grader in params["graders"]:
        if "xyflip" in grader and grader["xyflip"] is True:
            no_overlap_check += [tool["id"] for tool in grader["toolid"]]

    for toolid in gradeable:
        if toolid not in tool_data:
            data["format_errors"][name] = (
                f'Invalid data for tool "{toolid}" in submission.'
            )
            continue
        if tool_data[toolid]["name"] == "polyline" and tool_data[toolid]["closed"]:
            for spline in gradeable[toolid]:
                if "spline" in spline and (len(spline["spline"]) - 1) / 3 > 30:
                    data["format_errors"][name] = (
                        "A drawn polygon/region exceeds the allowed number of vertices (max 30)."
                    )
                    break
        elif (
            tool_data[toolid]["name"] in spline_based_tool_names
            and not tool_data[toolid]["readonly"]
            and tool_data[toolid]["id"] not in no_overlap_check
        ):
            if len(gradeable[toolid]) == 1:
                continue
            # get min and max x values of each object and see if they overlap more than 5 px
            ranges = [
                [
                    min(spline["spline"], key=lambda x: x[0])[0],
                    max(spline["spline"], key=lambda x: x[0])[0],
                ]
                for spline in gradeable[toolid]
            ]
            ranges = sorted(ranges, key=lambda rg: rg[0])
            overlap_tolerance = 5
            for i in range(len(ranges) - 1):
                if ranges[i + 1][0] >= ranges[i][1]:
                    continue
                overlap = min(ranges[i][1], ranges[i + 1][1]) - ranges[i + 1][0]
                if overlap > overlap_tolerance:
                    label = tool_data[toolid]["label"]
                    assert label is not None  # always set by _check_tool
                    data["format_errors"][name] = (
                        f'Multiple "{label}" lines are defined in the same range. '
                        "These lines are interpreted as functions, and only one "
                        "y-value can exist for any x-coordinate."
                    )
                    break


def grade(element_html: str, data: pl.QuestionData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    name = pl.get_string_attrib(element, "answers-name")
    # return if read-only
    read_only = pl.get_boolean_attrib(element, "read-only", READ_ONLY_DEFAULT)
    weight = pl.get_integer_attrib(element, "weight", WEIGHT_DEFAULT)

    if read_only:
        return

    data["partial_scores"][name] = _grade_with_staging(name, data, weight)


def _grade_with_staging(name: str, data: pl.QuestionData, weight: int) -> PartialScore:
    """Grade submissions using staged grading logic."""
    params: SketchAnswerParams = data["params"][name]
    graders = params["graders"]

    if len(graders) == 0:
        return {
            "score": 1,
            "weight": weight,
            "feedback": [{"correct": True, "feedback_text": "Correct!"}],
        }

    graders = sorted(graders, key=lambda grader: grader["stage"])
    staged = {}
    for grader in graders:
        staged.setdefault(grader["stage"], []).append(grader)

    debug = any(grader["debug"] for grader in graders)

    fixed_gradeable = _fixed_gradeable(params)

    # get the score, weight, feedback for each grader
    scores = []
    grader_weights = []
    all_feedback = []
    debug_messages = []
    num_correct = 0

    prev_stage_correct = True
    for stage, graders in staged.items():
        ignore_score = False
        if not prev_stage_correct:
            ignore_score = True
        for grader in graders:
            # We grade all criteria (even if a previous stage failed)
            grader_score, grader_weight, grader_feedback = grade_submission(
                grader, data, name, fixed_gradeable
            )
            grader_weights.append(grader_weight)
            if grader_score == 1:
                if not ignore_score:
                    # Correct answers are only worth points if the previous stage has passed
                    scores.append(1)
                    num_correct += 1
                else:
                    scores.append(0)
            else:
                # Incorrect answers block later stages and also trigger feedback
                scores.append(0)
                all_feedback.append(grader_feedback[0])
                if debug:
                    debug_messages += [grader_feedback]
                if stage != 0:
                    prev_stage_correct = False

    total_weights = sum(grader_weights)
    if total_weights == 0:
        raise ValueError("Total weight of all grading criteria cannot be zero.")
    percentage = 1 / total_weights
    score = round(
        sum(scores[i] * percentage * grader_weights[i] for i in range(len(scores))), 2
    )

    # Print feedback and potentially debug output (if the attribute is set)
    feedback_out = []
    if len(all_feedback) == 0:
        feedback_out += [{"correct": True, "feedback_text": "Correct!"}]
    elif not debug:
        feedback_out += [
            {"correct": False, "feedback_text": feedback}
            for feedback in all_feedback
            if feedback != ""
        ]
    else:
        feedback_out += [
            {
                "correct": False,
                "feedback_text": debug_message[0],
                "debug_mode": len(debug_message) > 1,
                "debug": [{"message": m} for m in debug_message[1:]],
            }
            for debug_message in debug_messages
            if debug_message[0] != ""
        ]
    return {
        "score": score,
        "weight": weight,
        "feedback": feedback_out,
    }


def test(element_html: str, data: pl.ElementTestData) -> None:
    element = lxml.html.fragment_fromstring(element_html)
    readonly = pl.get_boolean_attrib(element, "read-only", READ_ONLY_DEFAULT)

    if readonly:
        return

    name = pl.get_string_attrib(element, "answers-name")
    allow_blank = pl.get_boolean_attrib(element, "allow-blank", ALLOW_BLANK_DEFAULT)
    key = name + "-sketchresponse-submission"
    weight = pl.get_integer_attrib(element, "weight", WEIGHT_DEFAULT)
    result = data["test_type"]
    params: SketchAnswerParams = data["params"][name]
    solution_state = params["solution_state"]

    # If no solution is defined, we can't generate correct/incorrect submissions, so test invalid instead
    if result == "invalid" or (len(solution_state) == 0 and not allow_blank):
        data["format_errors"][name] = "No graph has been submitted."
        data["raw_submitted_answers"][key] = base64.b64encode(
            json.dumps({}).encode("utf-8")
        ).decode("utf-8")
        return

    tool_data = params["tool_data"]
    canvas_width = params["config"]["width"]
    canvas_height = params["config"]["height"]

    submission_state = copy.deepcopy(params["initial_state"])
    submitted_solution_state = copy.deepcopy(solution_state)
    # Solution annotations describe the displayed answer, not the student's
    # response. Read-only references keep their canonical initial tags below.
    for drawings in submitted_solution_state.values():
        for drawing in drawings:
            if isinstance(drawing, list):
                for point in drawing:
                    point.pop("tag", None)
            else:
                drawing.pop("tag", None)
    if result == "incorrect":
        submitted_solution_state = _corrupted_drawing_state(
            submitted_solution_state, tool_data
        )

    for tool_id, drawings in submitted_solution_state.items():
        if not tool_data[tool_id]["readonly"]:
            submission_state[tool_id] = drawings

    gradeable = _solution_to_gradeable(
        submission_state, tool_data, canvas_width, canvas_height
    )

    data["raw_submitted_answers"][key] = base64.b64encode(
        json.dumps({"data": submission_state, "gradeable": gradeable}).encode("utf-8")
    ).decode("utf-8")

    # submitted_answers is not valid test-phase data, so provide it only to the grader.
    grading_data: pl.QuestionData = copy.copy(data)
    grading_data["submitted_answers"] = {
        key: data["raw_submitted_answers"][key],
    }

    # Determine expected grading result by actually running the grading logic
    # Note that depending on the grading criteria and provided solution, it is both possible that the incorrect
    # submission gets some (or all) points, and that the supposedly correct solution gets less than full points
    data["partial_scores"][name] = _grade_with_staging(name, grading_data, weight)


def _fit_spline_with_repeated_points(points: list[list[float]]) -> list[list[float]]:
    # The Python fitter divides by zero on repeated points and on turnbacks.
    # Split at those points, retaining the browser's zero-length segments.
    fitted: list[list[float]] = []
    start = 0
    for index in range(1, len(points)):
        if points[index] == points[index - 1]:
            if index - start >= 2:
                segment = fitCurve(points[start:index], 0)
                fitted.extend(segment if not fitted else segment[1:])
            fitted.extend([points[index]] * (3 if fitted else 4))
            start = index
        elif index + 1 < len(points) and points[index - 1] == points[index + 1]:
            segment = fitCurve(points[start : index + 1], 0)
            fitted.extend(segment if not fitted else segment[1:])
            start = index
    if len(points) - start >= 2:
        segment = fitCurve(points[start:], 0)
        fitted.extend(segment if not fitted else segment[1:])
    return fitted


def _solution_to_gradeable(
    solution_state: dict[str, DrawingData],
    tool_data: dict[str, SketchTool],
    canvas_width: int,
    canvas_height: int,
) -> SketchGradeableData:
    """Convert solution_state (formatted for rendering) to gradeable submission format."""
    gradeable: SketchGradeableData = {}

    for tool_id, drawings in solution_state.items():
        tool_name = tool_data[tool_id]["name"]

        values: list[SketchItem]
        match tool_name:
            case "point":
                # Easy case: just need to convert from {"x": x, "y": y} dict to [x, y] list
                values = [{"point": [pt["x"], pt["y"]]} for pt in drawings]

            case "freeform":
                # format_drawing() already fits freeform curves to cubic Bézier segments,
                # so preserve their existing control points.
                values = [
                    {"spline": [[point["x"], point["y"]] for point in curve]}
                    for curve in drawings
                ]

            case "spline" | "polyline":
                # SketchResponse grades both tools with fitted curves.
                values = [
                    {
                        "spline": [
                            [
                                math.floor(x * 100 + 0.5) / 100,
                                math.floor(y * 100 + 0.5) / 100,
                            ]
                            for x, y in _fit_spline_with_repeated_points([
                                [point["x"], point["y"]] for point in curve
                            ])
                        ]
                    }
                    for curve in drawings
                    if len(curve) >= 2
                ]

            case "line-segment":
                # To convert points into the spline format, we need to add control points in-between each point pair.
                values = []
                curves = [drawings[i : i + 2] for i in range(0, len(drawings) - 1, 2)]
                for curve in curves:
                    pts = []
                    for i in range(len(curve) - 1):
                        p1 = [curve[i]["x"], curve[i]["y"]]
                        p2 = [curve[i + 1]["x"], curve[i + 1]["y"]]
                        ctrl1 = [
                            p1[0] + (p2[0] - p1[0]) / 3,
                            p1[1] + (p2[1] - p1[1]) / 3,
                        ]
                        ctrl2 = [
                            p1[0] + 2 * (p2[0] - p1[0]) / 3,
                            p1[1] + 2 * (p2[1] - p1[1]) / 3,
                        ]
                        pts += [p1, ctrl1, ctrl2]
                    pts.append([curve[-1]["x"], curve[-1]["y"]])
                    values.append({"spline": pts})

            case "horizontal-line":
                # For horizontal lines, we replace the arbitrary y-value with a spline that spans the canvas
                values = [
                    {
                        "spline": [
                            [0, d["y"]],
                            [canvas_width / 3, d["y"]],
                            [2 * canvas_width / 3, d["y"]],
                            [canvas_width, d["y"]],
                        ]
                    }
                    for d in drawings
                ]

            case "vertical-line":
                # For vertical lines, we replace the arbitrary x-value with a spline that spans the canvas
                values = [
                    {
                        "spline": [
                            [d["x"], 0],
                            [d["x"], canvas_height / 3],
                            [d["x"], 2 * canvas_height / 3],
                            [d["x"], canvas_height],
                        ]
                    }
                    for d in drawings
                ]

            case _:
                continue

        if tool_name in {"spline", "polyline"}:
            tag_points = [curve[0] for curve in drawings if len(curve) >= 2]
        elif tool_name == "freeform":
            tag_points = [curve[0] for curve in drawings]
        elif tool_name == "line-segment":
            tag_points = drawings[::2]
        else:
            tag_points = drawings
        for value, point in zip(values, tag_points, strict=True):
            if point.get("tag"):
                value["tag"] = point["tag"]
        gradeable[tool_id] = values

    # Fill empty lists for tools not in solution
    for tid in tool_data:
        if tid not in gradeable:
            gradeable[tid] = []

    return gradeable


def _fixed_gradeable(params: SketchAnswerParams) -> SketchGradeableData:
    tool_data = params["tool_data"]
    fixed_ids = {tool_id for tool_id, tool in tool_data.items() if tool["readonly"]}
    fixed_state = {
        tool_id: drawings
        for tool_id, drawings in params["initial_state"].items()
        if tool_id in fixed_ids
    }
    gradeable = _solution_to_gradeable(
        fixed_state, tool_data, params["config"]["width"], params["config"]["height"]
    )
    return {tool_id: gradeable[tool_id] for tool_id in fixed_ids}


def _corrupted_drawing_state(
    drawing_state: dict[str, DrawingData],
    tool_data: dict[str, SketchTool],
    offset: float = 200,
) -> dict[str, DrawingData]:
    """Mutate client drawing state to produce an incorrect submission.

    Applies two transformations to break as many grader types as possible:
    1. Reverses point order within each curve (breaks monotonicity, concavity)
    2. Shifts y-coordinates, or x-coordinates for vertical lines (breaks absolute
       position checks like match, match-function, greater-than, less-than)

    Returns:
        A mutated copy of the client drawing state.
    """
    mutated = copy.deepcopy(drawing_state)
    for tool_id, drawings in mutated.items():
        if tool_data[tool_id]["name"] == "vertical-line":
            for drawing in drawings:
                drawing["x"] += offset
            continue

        for drawing in drawings:
            if isinstance(drawing, list):
                drawing.reverse()
                for point in drawing:
                    point["y"] += offset
            else:
                drawing["y"] += offset
    return mutated
