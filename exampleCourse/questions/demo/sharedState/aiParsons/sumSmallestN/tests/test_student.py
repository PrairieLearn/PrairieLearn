import random

import pytest
from pytest_prairielearn_grader.fixture import StudentFixture


@pytest.mark.grading_data(name="sum_smallest_n([], 0)", points=1)
def test_empty(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("sum_smallest_n", [], 0) == 0


@pytest.mark.grading_data(name="sum_smallest_n([1, 3, 2, 0], 2)", points=1)
def test_small(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("sum_smallest_n", [1, 3, 2, 0], 2) == 1


@pytest.mark.grading_data(name="sum_smallest_n([9, 8, -1, 2, -3], 4)", points=1)
def test_negatives(sandbox: StudentFixture) -> None:
    assert sandbox.query_function("sum_smallest_n", [9, 8, -1, 2, -3], 4) == 6


@pytest.mark.grading_data(name="sum_smallest_n on random lists", points=7)
def test_random(sandbox: StudentFixture) -> None:
    for _ in range(10):
        length = random.randint(1, 100)
        n = random.randint(1, length)
        lst = [random.randint(-100, 100) for _ in range(length)]
        assert sandbox.query_function("sum_smallest_n", lst, n) == sum(
            sorted(lst)[:n]
        ), f"sum_smallest_n({lst}, {n})"
