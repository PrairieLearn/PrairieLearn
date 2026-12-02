"""Write-code question that feeds the shared collection of sorting mistakes.

parse() runs on every Save and Grade, before the external grader. See
serverFilesCourse/ai_distractors.py for what is recorded and how.
"""

import ai_distractors as ai

SPEC = "Write sum_smallest_n(int_list, n) that returns the sum of the n smallest integers in int_list. n is at most the length of int_list."


def parse(data):
    ai.record_submission(data, spec=SPEC, origin="sum_smallest_n")
