"""Parsons question whose distractors are chosen from the student's own mistakes.

generate() reads the shared collection filled by the write-code questions. A
collected mistake whose kind has a hand-written distractor below selects it; other
mistakes are mapped onto this solution by the model. With nothing collected, all
hand-written distractors are shown. See serverFilesCourse/ai_distractors.py.
"""

import ai_distractors as ai

SPEC = "Write collect_evens_in_order(nums) that returns a new list containing only the even numbers from nums, in ascending order."
SOLUTION = [  # tag, indent, line
    ("1", 0, "def collect_evens_in_order(nums):"),
    ("2", 1, "even_nums = []"),
    ("3", 1, "for num in sorted(nums):"),
    ("4", 2, "if num % 2 == 0:"),
    ("5", 3, "even_nums.append(num)"),
    ("6", 1, "return even_nums"),
]
AUTHORED = [  # hand-written distractors; "kind" is an id from ai.TAXONOMY
    {
        "kind": "missing_sort",
        "for_tag": "3",
        "block": "for num in nums:",
        "feedback": "This iterates through the numbers but in unsorted order so the resulting even_nums list will also be unsorted.",
    },
    {
        "kind": "wrong_sort_name",
        "for_tag": "3",
        "block": "for num in sort(nums):",
        "feedback": "This attempts to call either the sort or sorted functions but uses the incorrect syntax for doing so.",
    },
    {
        "kind": "sort_returns_none",
        "for_tag": "3",
        "block": "for num in nums.sort():",
        "feedback": "lst.sort() does sort nums but returns None rather than the sorted list. Therefore, this line is attempting to iterate over None rather than the sorted list of numbers.",
    },
]


def generate(data):
    ai.build_parsons(data, solution=SOLUTION, spec=SPEC, authored=AUTHORED)
