import importlib
import json
import math
from pathlib import Path

import lxml.html
import pytest

pl_drawing = importlib.import_module("pl-drawing")


@pytest.mark.parametrize("ai_grading", [False, True])
def test_render_drawing_controls_and_hint(
    ai_grading: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(Path(__file__).parent)
    data = make_question_data()
    data.update(
        panel="question",
        ai_grading=ai_grading,
        editable=True,
        options={"base_url": "/", "client_files_extensions_url": "/extensions"},
    )
    result = pl_drawing.render(
        '<pl-drawing answers-name="drawing" gradable="true" show-tolerance-hint="true" '
        'tolerance-hint="Tolerance hint"><pl-controls><pl-drawing-button '
        'type="pl-vector"></pl-drawing-button></pl-controls></pl-drawing>',
        data,
    )
    tree = lxml.html.fragment_fromstring(result, create_parent=True)
    assert len(tree.xpath(".//canvas")) == 1
    assert bool(tree.xpath(".//button")) is not ai_grading
    assert ("Tolerance hint" in tree.text_content()) is not ai_grading
    options = json.loads(tree.xpath(".//@data-options")[0])
    assert options["editable"] is not ai_grading


def test_render_saved_drawing_as_data(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(Path(__file__).parent)
    label = 'A & "`${savedLabel}`" </script>'
    data = make_question_data(
        submitted_answers={"test": [{"id": 0, "type": "pl-text", "label": label}]}
    )
    data.update(
        panel="submission",
        ai_grading=False,
        options={"base_url": "/", "client_files_extensions_url": "/extensions"},
    )

    result = pl_drawing.render(build_element_html(), data)
    tree = lxml.html.fragment_fromstring(result, create_parent=True)
    assert not tree.xpath(".//script[contains(., 'savedLabel')]")
    answer = json.loads(tree.xpath(".//@data-input-answer")[0])
    assert answer[0]["label"] == label


def build_element_html(
    answers_name: str = "test",
    gradable: bool = True,
    weight: int | None = None,
    allow_blank: bool | None = None,
    show_score: bool | None = None,
) -> str:
    attrs = [f'answers-name="{answers_name}"', f'gradable="{str(gradable).lower()}"']
    if weight is not None:
        attrs.append(f'weight="{weight}"')
    if allow_blank is not None:
        attrs.append(f'allow-blank="{str(allow_blank).lower()}"')
    if show_score is not None:
        attrs.append(f'show-score="{str(show_score).lower()}"')

    return f"""<pl-drawing {" ".join(attrs)}>
        <pl-drawing-answer>
            <pl-point x1="100" y1="100"></pl-point>
        </pl-drawing-answer>
    </pl-drawing>"""


def make_question_data(
    submitted_answers: dict | None = None,
    correct_answers: dict | None = None,
    format_errors: dict | None = None,
    partial_scores: dict | None = None,
) -> dict:
    return {
        "submitted_answers": submitted_answers or {},
        "correct_answers": correct_answers or {},
        "format_errors": format_errors or {},
        "partial_scores": partial_scores or {},
        "extensions": {},
    }


def test_parse_blank_submission_without_allow_blank_sets_error() -> None:
    element_html = build_element_html(allow_blank=False)
    data = make_question_data(submitted_answers={"test": "[]"})

    pl_drawing.parse(element_html, data)

    assert "test" in data["format_errors"]
    assert data["submitted_answers"]["test"] is None


def test_parse_malformed_json_with_allow_blank_sets_error() -> None:
    element_html = build_element_html(allow_blank=True)
    data = make_question_data(submitted_answers={"test": "not json"})

    pl_drawing.parse(element_html, data)

    assert "test" in data["format_errors"]
    assert data["submitted_answers"]["test"] is None


def test_parse_blank_submission_with_allow_blank_no_error() -> None:
    element_html = build_element_html(allow_blank=True)
    data = make_question_data(submitted_answers={"test": "[]"})

    pl_drawing.parse(element_html, data)

    assert "test" not in data["format_errors"]


def test_parse_none_submission_with_allow_blank_no_error() -> None:
    element_html = build_element_html(allow_blank=True)
    data = make_question_data(submitted_answers={})

    pl_drawing.parse(element_html, data)

    assert "test" not in data["format_errors"]


def test_parse_valid_submission_works_with_allow_blank() -> None:
    element_html = build_element_html(allow_blank=True)
    valid_answer = [{"id": 1, "type": "pl-point", "x1": 100, "y1": 100}]
    data = make_question_data(submitted_answers={"test": json.dumps(valid_answer)})

    pl_drawing.parse(element_html, data)

    assert "test" not in data["format_errors"]
    assert data["submitted_answers"]["test"] == valid_answer


def test_grade_blank_submission_without_allow_blank_sets_error() -> None:
    element_html = build_element_html(allow_blank=False)
    data = make_question_data(
        submitted_answers={"test": None},
        correct_answers={"test": []},
    )

    pl_drawing.grade(element_html, data)

    assert "test" in data["format_errors"]
    assert "test" not in data["partial_scores"]


def test_grade_blank_with_all_optional_refs_scores_full() -> None:
    element_html = build_element_html(allow_blank=True)
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "optional_grading": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": None},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    assert "test" not in data["format_errors"]
    assert "test" in data["partial_scores"]
    assert math.isclose(data["partial_scores"]["test"]["score"], 1.0)


def test_grade_blank_submission_with_allow_blank_scores_zero() -> None:
    element_html = build_element_html(allow_blank=True)
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": None},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    assert "test" not in data["format_errors"]
    assert "test" in data["partial_scores"]
    assert math.isclose(data["partial_scores"]["test"]["score"], 0.0)


def test_grade_blank_submission_with_allow_blank_uses_weight() -> None:
    element_html = build_element_html(allow_blank=True, weight=5)
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": None},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    assert data["partial_scores"]["test"]["weight"] == 5


def test_grade_blank_submission_with_allow_blank_feedback_structure() -> None:
    element_html = build_element_html(allow_blank=True)
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": None},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    feedback = data["partial_scores"]["test"]["feedback"]
    assert feedback["correct"] is False
    assert feedback["partial"] is False
    assert feedback["incorrect"] is True
    assert "missing" in feedback
    assert "matches" in feedback


def test_grade_uses_custom_weight() -> None:
    element_html = build_element_html(weight=3, allow_blank=True)
    data = make_question_data(
        submitted_answers={"test": []},
        correct_answers={"test": []},
    )

    pl_drawing.grade(element_html, data)

    assert data["partial_scores"]["test"]["weight"] == 3


def test_grade_default_weight_is_one() -> None:
    element_html = build_element_html(allow_blank=True)
    data = make_question_data(
        submitted_answers={"test": []},
        correct_answers={"test": []},
    )

    pl_drawing.grade(element_html, data)

    assert data["partial_scores"]["test"]["weight"] == 1


def test_grade_only_initial_objects_without_allow_blank_sets_error() -> None:
    element_html = build_element_html(allow_blank=False)
    initial_objects = [
        {
            "id": 0,
            "type": "pl-rectangle",
            "gradingName": "pl-rectangle",
            "graded": False,
            "left": 100,
            "top": 100,
            "width": 50,
            "height": 50,
        }
    ]
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": initial_objects},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    assert "test" in data["format_errors"]
    assert "test" not in data["partial_scores"]


def test_grade_only_initial_objects_with_allow_blank_scores_zero() -> None:
    element_html = build_element_html(allow_blank=True)
    initial_objects = [
        {
            "id": 0,
            "type": "pl-rectangle",
            "gradingName": "pl-rectangle",
            "graded": False,
            "left": 100,
            "top": 100,
            "width": 50,
            "height": 50,
        }
    ]
    reference = [
        {
            "id": 0,
            "type": "pl-point",
            "gradingName": "pl-point",
            "graded": True,
            "x1": 100,
            "y1": 100,
        }
    ]
    data = make_question_data(
        submitted_answers={"test": initial_objects},
        correct_answers={"test": reference},
    )

    pl_drawing.grade(element_html, data)

    assert "test" not in data["format_errors"]
    assert "test" in data["partial_scores"]
    assert math.isclose(data["partial_scores"]["test"]["score"], 0.0)


def test_prepare_error_box_uses_parent_tol_and_matches_grading() -> None:
    element_html = """<pl-drawing answers-name="test" gradable="true" tol="5">
        <pl-drawing-answer draw-error-box="true">
            <pl-point x1="100" y1="100"></pl-point>
            <pl-vector x1="100" y1="100" width="60" angle="0"></pl-vector>
            <pl-paired-vector x1="100" y1="100" x2="200" y2="200" width="60" angle1="0" angle2="180"></pl-paired-vector>
            <pl-arc-vector x1="100" y1="100"></pl-arc-vector>
            <pl-distributed-load x1="100" y1="100" width="60" w1="20" w2="20" angle="0"></pl-distributed-load>
        </pl-drawing-answer>
    </pl-drawing>"""
    data = make_question_data()

    pl_drawing.prepare(element_html, data)

    by_type = {obj["type"]: obj for obj in data["correct_answers"]["test"]}
    assert by_type["pl-point"]["drawErrorBox"] is True
    assert math.isclose(by_type["pl-point"]["widthErrorBox"], 10.0)
    assert math.isclose(by_type["pl-point"]["heightErrorBox"], 10.0)
    assert math.isclose(by_type["pl-vector"]["widthErrorBox"], 70.0)
    assert math.isclose(by_type["pl-vector"]["heightErrorBox"], 10.0)
    assert math.isclose(by_type["pl-paired-vector"]["widthErrorBox1"], 130.0)
    assert math.isclose(by_type["pl-paired-vector"]["heightErrorBox1"], 10.0)
    assert math.isclose(by_type["pl-paired-vector"]["widthErrorBox2"], 130.0)
    assert math.isclose(by_type["pl-paired-vector"]["heightErrorBox2"], 10.0)
    assert math.isclose(by_type["pl-arc-vector"]["widthErrorBox"], 10.0)
    assert math.isclose(by_type["pl-arc-vector"]["heightErrorBox"], 10.0)
    assert math.isclose(by_type["pl-distributed-load"]["widthErrorBox"], 10.0)
    assert math.isclose(by_type["pl-distributed-load"]["heightErrorBox"], 32.0)

    point_only_html = """<pl-drawing answers-name="test" gradable="true" tol="5">
        <pl-drawing-answer draw-error-box="true">
            <pl-point x1="100" y1="100"></pl-point>
        </pl-drawing-answer>
    </pl-drawing>"""
    point_data = make_question_data()
    pl_drawing.prepare(point_only_html, point_data)
    ref = point_data["correct_answers"]["test"]
    half_width = ref[0]["widthErrorBox"] / 2

    inside_data = make_question_data(
        submitted_answers={
            "test": [
                {
                    "id": 0,
                    "type": "pl-point",
                    "gradingName": "pl-point",
                    "graded": True,
                    "left": 100 + half_width,
                    "top": 100,
                }
            ]
        },
        correct_answers={"test": ref},
    )
    pl_drawing.grade(point_only_html, inside_data)
    assert math.isclose(inside_data["partial_scores"]["test"]["score"], 1.0)

    outside_data = make_question_data(
        submitted_answers={
            "test": [
                {
                    "id": 0,
                    "type": "pl-point",
                    "gradingName": "pl-point",
                    "graded": True,
                    "left": 100 + half_width + 1,
                    "top": 100,
                }
            ]
        },
        correct_answers={"test": ref},
    )
    pl_drawing.grade(point_only_html, outside_data)
    assert math.isclose(outside_data["partial_scores"]["test"]["score"], 0.0)


def test_prepare_offset_tol_elements_use_parent_tol_and_match_grading() -> None:
    element_html = """<pl-drawing answers-name="test" gradable="true" tol="4">
        <pl-drawing-answer draw-error-box="true">
            <pl-controlled-line x1="20" y1="40" x2="100" y2="80" offset-tol-x="3" offset-tol-y="7"></pl-controlled-line>
            <pl-controlled-curved-line x1="20" y1="40" x2="100" y2="80" x3="60" y3="120" offset-tol-x="3" offset-tol-y="4" offset-control-tol-x="6" offset-control-tol-y="8"></pl-controlled-curved-line>
            <pl-graph-line origin='{"x": 100, "y": 200}' end-points='[{"x": 0, "y": 0}, {"x": 80, "y": 40}, {"x": 40, "y": 60}]' offset-tol-x="3" offset-tol-y="4" offset-control-tol-x="6" offset-control-tol-y="8"></pl-graph-line>
        </pl-drawing-answer>
    </pl-drawing>"""
    data = make_question_data()

    pl_drawing.prepare(element_html, data)

    line, curved, graph_curved = data["correct_answers"]["test"]
    assert math.isclose(line["widthErrorBox"], 14.0)
    assert math.isclose(line["heightErrorBox"], 22.0)
    assert math.isclose(curved["widthErrorBox"], 14.0)
    assert math.isclose(curved["heightErrorBox"], 16.0)
    assert math.isclose(curved["widthErrorBoxControl"], 20.0)
    assert math.isclose(curved["heightErrorBoxControl"], 24.0)
    assert math.isclose(graph_curved["widthErrorBox"], 14.0)
    assert math.isclose(graph_curved["heightErrorBox"], 16.0)
    assert math.isclose(graph_curved["widthErrorBoxControl"], 20.0)
    assert math.isclose(graph_curved["heightErrorBoxControl"], 24.0)

    line_only_html = """<pl-drawing answers-name="test" gradable="true" tol="4">
        <pl-drawing-answer draw-error-box="true">
            <pl-controlled-line x1="20" y1="40" x2="100" y2="80" offset-tol-x="3" offset-tol-y="7"></pl-controlled-line>
        </pl-drawing-answer>
    </pl-drawing>"""
    line_data = make_question_data()
    pl_drawing.prepare(line_only_html, line_data)
    ref = line_data["correct_answers"]["test"]
    half_width = ref[0]["widthErrorBox"] / 2

    inside_data = make_question_data(
        submitted_answers={
            "test": [
                {
                    "id": 0,
                    "type": "pl-controlled-line",
                    "gradingName": "pl-controlled-line",
                    "graded": True,
                    "x1": 20 + half_width,
                    "y1": 40,
                    "x2": 100,
                    "y2": 80,
                }
            ]
        },
        correct_answers={"test": ref},
    )
    pl_drawing.grade(line_only_html, inside_data)
    assert math.isclose(inside_data["partial_scores"]["test"]["score"], 1.0)

    outside_data = make_question_data(
        submitted_answers={
            "test": [
                {
                    "id": 0,
                    "type": "pl-controlled-line",
                    "gradingName": "pl-controlled-line",
                    "graded": True,
                    "x1": 20 + half_width + 1,
                    "y1": 40,
                    "x2": 100,
                    "y2": 80,
                }
            ]
        },
        correct_answers={"test": ref},
    )
    pl_drawing.grade(line_only_html, outside_data)
    assert math.isclose(outside_data["partial_scores"]["test"]["score"], 0.0)


def test_prepare_error_box_uses_parent_grid_size_and_propagates_to_groups() -> None:
    element_html = """<pl-drawing answers-name="test" gradable="true" grid-size="40">
        <pl-drawing-answer draw-error-box="true">
            <pl-drawing-group>
                <pl-point x1="100" y1="100"></pl-point>
            </pl-drawing-group>
        </pl-drawing-answer>
    </pl-drawing>"""
    data = make_question_data()

    pl_drawing.prepare(element_html, data)

    point = data["correct_answers"]["test"][0]
    assert math.isclose(point["widthErrorBox"], 40.0)
    assert math.isclose(point["heightErrorBox"], 40.0)


def test_prepare_zero_grid_size_uses_default_tol_and_preserves_paired_vector_defaults() -> (
    None
):
    element_html = """<pl-drawing answers-name="test" gradable="true" grid-size="0">
        <pl-drawing-answer draw-error-box="true">
            <pl-point x1="100" y1="100"></pl-point>
            <pl-paired-vector></pl-paired-vector>
        </pl-drawing-answer>
    </pl-drawing>"""
    data = make_question_data()

    pl_drawing.prepare(element_html, data)

    point, paired = data["correct_answers"]["test"]
    assert math.isclose(point["widthErrorBox"], 20.0)
    assert math.isclose(point["heightErrorBox"], 20.0)
    assert math.isclose(paired["x1"], 40.0)
    assert math.isclose(paired["y1"], 20.0)
    assert math.isclose(paired["x2"], 60.0)
    assert math.isclose(paired["y2"], 40.0)
    assert math.isclose(paired["heightErrorBox1"], 20.0)
    assert math.isclose(paired["heightErrorBox2"], 20.0)


def test_render_initial_error_box_uses_parent_tol(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.chdir(Path(__file__).parent)
    data = make_question_data()
    data.update(
        panel="question",
        ai_grading=False,
        editable=True,
        options={"base_url": "/", "client_files_extensions_url": "/extensions"},
    )
    result = pl_drawing.render(
        """<pl-drawing gradable="false" tol="5">
            <pl-drawing-initial draw-error-box="true">
                <pl-point x1="100" y1="100"></pl-point>
            </pl-drawing-initial>
        </pl-drawing>""",
        data,
    )
    tree = lxml.html.fragment_fromstring(result, create_parent=True)
    script = tree.xpath(".//script")[0].text
    rendered_items = json.loads(
        script.split("let submitted_answer = JSON.parse(`")[1].split("`)")[0]
    )
    assert rendered_items[0]["drawErrorBox"] is True
    assert math.isclose(rendered_items[0]["widthErrorBox"], 10.0)
    assert math.isclose(rendered_items[0]["heightErrorBox"], 10.0)


def test_prepare_default_point_error_box_matches_point_position() -> None:
    element_html = """<pl-drawing answers-name="test" gradable="true" tol="5">
        <pl-drawing-answer draw-error-box="true">
            <pl-point></pl-point>
        </pl-drawing-answer>
    </pl-drawing>"""
    data = make_question_data()

    pl_drawing.prepare(element_html, data)

    point = data["correct_answers"]["test"][0]
    assert math.isclose(point["left"], 20.0)
    assert math.isclose(point["top"], 20.0)
    assert math.isclose(point["XcenterErrorBox"], point["left"])
    assert math.isclose(point["YcenterErrorBox"], point["top"])
