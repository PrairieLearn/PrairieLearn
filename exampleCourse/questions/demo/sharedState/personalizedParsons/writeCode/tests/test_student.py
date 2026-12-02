import random

import pytest
from pytest_prairielearn_grader.fixture import StudentFixture


@pytest.mark.grading_data(name="count_occurrences([3, 1, 3, 2, 3], 3)", points=1)
def test_example(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("count_occurrences", [3, 1, 3, 2, 3], 3) == 3


@pytest.mark.grading_data(name="count_occurrences([], 5)", points=1)
def test_empty(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("count_occurrences", [], 5) == 0


@pytest.mark.grading_data(name="count_occurrences([1, 2, 4], 3)", points=1)
def test_absent(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("count_occurrences", [1, 2, 4], 3) == 0


@pytest.mark.grading_data(name="count_occurrences on random lists", points=7)
def test_random(sandbox: StudentFixture) -> None:
    for _ in range(10):
        values = [random.randint(0, 5) for _ in range(random.randint(1, 20))]
        target = random.randint(0, 5)
        assert sandbox.query_function(
            "count_occurrences", values, target
        ) == values.count(target), f"count_occurrences({values}, {target})"
