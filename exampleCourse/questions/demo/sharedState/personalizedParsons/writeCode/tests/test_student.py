import random

import pytest
from pytest_prairielearn_grader.fixture import StudentFixture


@pytest.mark.grading_data(name="get_sorted_positives([6, -4, 2, -10, 8])", points=1)
def test_mixed(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("get_sorted_positives", [6, -4, 2, -10, 8]) == [
        2,
        6,
        8,
    ]


@pytest.mark.grading_data(name="get_sorted_positives([-7, -1, -3, -9, -5])", points=1)
def test_all_negative(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("get_sorted_positives", [-7, -1, -3, -9, -5]) == []


@pytest.mark.grading_data(name="get_sorted_positives([10, 9, ..., 1])", points=1)
def test_descending(sandbox: StudentFixture) -> None:
    assert sandbox.query_function(
        "get_sorted_positives", list(range(10, 0, -1))
    ) == list(range(1, 11))


@pytest.mark.grading_data(name="get_sorted_positives on random lists", points=7)
def test_random(sandbox: StudentFixture) -> None:
    for length in range(1, 12):
        lst = [random.randint(-2000, 500) for _ in range(length)]
        expected = sorted(x for x in lst if x > 0)
        assert sandbox.query_function("get_sorted_positives", lst) == expected, (
            f"get_sorted_positives({lst})"
        )
