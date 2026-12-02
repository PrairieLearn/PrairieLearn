"""Records which sorting misconceptions a submission shows.

Each misconception is a boolean in the `sortingMisconceptions` shared-state
object, which the Parsons question in this assessment reads to choose its
distractors. Misuse of sort/sorted is detected from the code's syntax tree. If
the OPENAI_API_KEY environment variable is set, a model also looks for the
misconceptions that need the code's logic to be understood.
"""

import ast
import base64
import json
import os
import urllib.request

TASK = "Write get_sorted_positives(int_list) that returns the positive values in int_list, in ascending order."

# Keys must match the properties of `sortingMisconceptions` in infoCourse.json.
MISCONCEPTIONS = {
    "sortReturnsNone": "Uses the return value of list.sort() (assigns, returns, or iterates over it), but list.sort() sorts in place and returns None.",
    "invalidSortCall": "Calls a sorting function that does not exist, such as sort(x) or x.sorted().",
    "missingSort": "Never sorts the values, or calls sorted(x) without using the new list it returns.",
    "wrongCondition": "The filtering condition keeps the wrong values, for example `>= 0` instead of `> 0`.",
    "resultOverwritten": "Replaces the result on each loop iteration (`result = x`) instead of adding to it (`result.append(x)`).",
}

PROMPT = f"""You review a student's attempt at a short Python function in an
introductory course. Report which of the misconceptions below the code shows.
Report one only if the code actually contains it and it makes the function
return a wrong result. Ignore syntax errors, style, and efficiency. Code that
solves the task in a different way from what you would write is not wrong.

Task: {TASK}

Misconceptions:
{chr(10).join(f"- {name}: {description}" for name, description in MISCONCEPTIONS.items())}
"""

RESPONSE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["analysis", "misconceptions"],
    "properties": {
        "analysis": {"type": "string"},
        "misconceptions": {
            "type": "array",
            "items": {"type": "string", "enum": list(MISCONCEPTIONS)},
        },
    },
}


def detect_from_syntax_tree(code: str) -> set[str]:
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return set()

    # Calls whose return value is thrown away, like a bare `lst.sort()` line.
    discarded = {
        id(node.value)
        for node in ast.walk(tree)
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call)
    }
    found: set[str] = set()
    sorts = False
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = node.func.id if isinstance(node.func, ast.Name) else None
        method = node.func.attr if isinstance(node.func, ast.Attribute) else None
        if name == "sorted" and id(node) not in discarded:
            sorts = True
        elif method == "sort":
            if id(node) in discarded:
                sorts = True
            else:
                found.add("sortReturnsNone")
        elif name == "sort" or method == "sorted":
            found.add("invalidSortCall")
    if not sorts and not found:
        found.add("missingSort")
    return found


def detect_with_model(code: str, api_key: str) -> set[str]:
    body = {
        "model": "gpt-4o",
        "messages": [
            {"role": "system", "content": PROMPT},
            {"role": "user", "content": code},
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "result",
                "strict": True,
                "schema": RESPONSE_SCHEMA,
            },
        },
    }
    request = urllib.request.Request(
        "https://api.openai.com/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {api_key}",
        },
    )
    # PrairieLearn stops a server.py function after 10 seconds.
    with urllib.request.urlopen(request, timeout=8) as response:
        content = json.load(response)["choices"][0]["message"]["content"]
    return set(json.loads(content)["misconceptions"])


def parse(data):
    code = "".join(
        base64.b64decode(f["contents"]).decode()
        for f in data["submitted_answers"].get("_files", [])
        if f["name"] == "student_code.py"
    )
    if not code.strip():
        return

    found = detect_from_syntax_tree(code)
    error = None
    api_key = os.environ.get("OPENAI_API_KEY")
    if api_key:
        # A failed model call shouldn't block the submission from being graded.
        try:
            found |= detect_with_model(code, api_key)
        except Exception as e:
            error = f"{type(e).__name__}: {e}"

    # Misconceptions are only ever added, so a later correct submission doesn't
    # erase what an earlier one showed.
    for name in found:
        data["shared_state"]["misconceptions"][name] = True

    # Kept with the submission so instructors can see what was detected.
    data["submitted_answers"]["_misconceptions"] = {
        "found": sorted(found),
        "error": error,
    }
