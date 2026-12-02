import random

import pytest
from pytest_prairielearn_grader.fixture import StudentFixture


@pytest.mark.grading_data(name="is_sorted([3, 7, 4, -15])", points=1)
def test_unsorted(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("is_sorted", [3, 7, 4, -15]) is False


@pytest.mark.grading_data(name="is_sorted([21, 22, 23, 24, 25])", points=1)
def test_sorted(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("is_sorted", [21, 22, 23, 24, 25]) is True


@pytest.mark.grading_data(name="is_sorted([5, 1, 7, 0, 2])", points=1)
def test_unsorted_start(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("is_sorted", [5, 1, 7, 0, 2]) is False


@pytest.mark.grading_data(name="is_sorted on random lists", points=5)
def test_random(sandbox: StudentFixture) -> None:
    for length in range(10, 30):
        lst = [random.randint(-2000, 500) for _ in range(length)]
        if random.randint(0, 1):
            lst.sort()
        assert sandbox.query_function("is_sorted", lst) == (lst == sorted(lst)), (
            f"is_sorted({lst})"
        )
