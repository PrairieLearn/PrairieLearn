"""Parsons question whose distractors are chosen from the student's own mistakes.

generate() reads the shared collection filled by the write-code questions. A
collected mistake whose kind has a hand-written distractor below selects it; other
mistakes are mapped onto this solution by the model. With nothing collected, all
hand-written distractors are shown. See serverFilesCourse/ai_distractors.py.
"""

import ai_distractors as ai

SPEC = "Write flatten_n_sort(list_o_lists) that takes a list of lists of numbers and returns a single sorted list of all the numbers."
SOLUTION = [  # tag, indent, line
    ("1", 0, "def flatten_n_sort(list_o_lists):"),
    ("2", 1, "flattened_list = []"),
    ("3", 1, "for sublist in list_o_lists:"),
    ("4", 2, "flattened_list.extend(sublist)"),
    ("5", 1, "return sorted(flattened_list)"),
]
AUTHORED = [  # hand-written distractors; "kind" is an id from ai.TAXONOMY
    {
        "kind": "missing_sort",
        "for_tag": "5",
        "block": "return flattened_list",
        "feedback": "This returns the flattened list in the order the numbers were found but does not sort the numbers within.",
    },
    {
        "kind": "wrong_sort_name",
        "for_tag": "5",
        "block": "return sort(flattened_list)",
        "feedback": "This either attempts to call the sort or sorted function on flattened_list but uses the incorrect syntax",
    },
    {
        "kind": "sort_returns_none",
        "for_tag": "5",
        "block": "return flattened_list.sort()",
        "feedback": "This sorts the flattened_list inplace but the result of lst.sort() is None so this function returns None rather than the sorted list.",
    },
]


def generate(data):
    ai.build_parsons(data, solution=SOLUTION, spec=SPEC, authored=AUTHORED)
