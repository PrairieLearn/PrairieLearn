"""Write-code question that feeds the shared collection of sorting mistakes.

parse() runs on every Save and Grade, before the external grader. See
serverFilesCourse/ai_distractors.py for what is recorded and how.
"""

import ai_distractors as ai

SPEC = "Write get_sorted_positives(int_list) that returns a list of the positive values in int_list, in ascending order."


def parse(data):
    ai.record_submission(data, spec=SPEC, origin="get_sorted_positives")
