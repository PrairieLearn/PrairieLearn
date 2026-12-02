"""Chooses distractors from the misconceptions recorded by the write-code question.

Each key of DISTRACTORS is a property of the `sortingMisconceptions` shared-state
object. Only the distractors for misconceptions the student showed are used; if
none were recorded (or the write-code question wasn't attempted), all are used.
"""

# Misconception: (tag of the correct block it replaces, block, feedback)
DISTRACTORS = {
    "sortReturnsNone": (
        "loop",
        "for num in nums.sort():",
        "nums.sort() sorts the list in place and returns None, so this loop tries to iterate over None.",
    ),
    "invalidSortCall": (
        "loop",
        "for num in sort(nums):",
        "Python has no built-in function named sort.",
    ),
    "missingSort": (
        "loop",
        "for num in nums:",
        "This visits the numbers in their original order, so the result won't be sorted.",
    ),
    "wrongCondition": (
        "if",
        "if num % 2 == 1:",
        "This condition is true for odd numbers, not even ones.",
    ),
    "resultOverwritten": (
        "append",
        "even_nums = num",
        "This replaces the list with a single number instead of adding the number to it.",
    ),
}


def generate(data):
    shown = data["shared_state"]["misconceptions"]
    personalized = [name for name in DISTRACTORS if shown[name]]
    data["params"]["personalized"] = bool(personalized)
    data["params"]["distractors"] = [
        {"for_tag": tag, "block": block, "feedback": feedback}
        for tag, block, feedback in (
            DISTRACTORS[name] for name in personalized or DISTRACTORS
        )
    ]
