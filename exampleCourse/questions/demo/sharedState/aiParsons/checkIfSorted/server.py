"""Write-code question that feeds the shared collection of sorting mistakes.

parse() runs on every Save and Grade, before the external grader. See
serverFilesCourse/ai_distractors.py for what is recorded and how.
"""

import ai_distractors as ai

SPEC = "Write is_sorted(lst) that returns True if the list is sorted in ascending order and False otherwise."


def parse(data):
    ai.record_submission(data, spec=SPEC, origin="is_sorted")
