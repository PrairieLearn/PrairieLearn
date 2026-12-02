"""Chooses distractors from the misconceptions recorded by the write-code question.

Each key of DISTRACTORS is a property of the `loopMisconceptions` shared-state
object. Only the distractors for misconceptions the student showed are used; if
none were recorded (or the write-code question wasn't attempted), all are used.
"""

# Misconception: (tag of the correct block it replaces, block, feedback)
DISTRACTORS = {
    "missingColon": (
        "loop",
        "for word in words",
        "A line that starts a loop must end with a colon.",
    ),
    "assignInCondition": (
        "if",
        "if len(word) = length:",
        "A single = assigns a value, so it can't be used to compare two values.",
    ),
    "accumulatorOverwritten": (
        "update",
        "count = 1",
        "This sets count to 1 every time instead of adding 1 to it.",
    ),
    "resultNotStored": (
        "update",
        "count + 1",
        "This computes count + 1 but never stores the result, so count doesn't change.",
    ),
    "printInsteadOfReturn": (
        "return",
        "print(count)",
        "This displays the count but doesn't return it to the code that called the function.",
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
