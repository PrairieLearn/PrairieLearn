"""Personalised Parsons distractors from a student's own coding mistakes.

Used by the questions in `questions/demo/sharedState/aiParsons/`, which share
the `sortingMistakes` shared-state object.

1. ACQUIRE. Write-code questions call `record_submission()` from `parse()`.
   CPython reports syntax errors deterministically; a model reports the rest.
   Logic errors are the main target. Every mistake is classified into the
   fixed TAXONOMY below, must quote a line
   that is verbatim in the submission, and must come with a failing example.
   Mistakes from all write-code questions merge into one shared-state
   collection, one entry per kind with a recurrence count.

2. MAP. Parsons questions call `build_parsons()` from `generate()`. For each
   collected mistake, a hand-written distractor of the same kind is used when
   the question has one; only mistakes nobody anticipated go to the model, one
   short call per mistake in parallel, each returning an explicit decision.
   Generated lines are checked statically before they are shown, and slots are
   filled logic mistakes first. With nothing to personalise, the
   question falls back to its hand-written distractors.

Without an OpenAI API key, only CPython syntax errors are recorded and mistakes
without a hand-written distractor are skipped. The key is read from the
`OPENAI_API_KEY` environment variable, else from
`serverFilesCourse/secrets/openai_api_key.txt` (git-ignored; never commit it).

The model is called over raw HTTP (urllib): the PrairieLearn Python worker has no
OpenAI SDK. Student code and model output are never executed here; all checks
are `ast.parse` only.
"""

import ast
import base64
import concurrent.futures
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request

API_URL = "https://api.openai.com/v1/chat/completions"
MODEL = "gpt-4o"
REQUEST_TIMEOUT_S = 8  # PrairieLearn kills a server.py phase after 10 s

MAX_MISTAKES = 8  # entries kept in shared state (4096 bytes per object)
MAX_STATE_BYTES = 3500
MAX_DISTRACTORS = 4
MAX_PER_TAG = 3
MAX_SYNTAX_DISTRACTORS = 1  # logic mistakes are the point; syntax ones only fill in
MAX_SYNTAX_PASSES = 5
MAX_MAP_CALLS = (
    5  # mistakes sent to the model per Parsons question, one parallel call each
)

# ---------------------------------------------------------------------------------
# Taxonomy: the only mistake kinds the pipeline records.
#   description  shown to the model and to analysts
#   syntax       True  = only possible when CPython reports a syntax error
#                False = the program must still parse
#                None  = either
#   pattern      regex the offending line must match, or None
#   feedback     generic student-facing sentence, used when the model's own
#                feedback gives the answer away
# ---------------------------------------------------------------------------------
TAXONOMY = {
    "sort_returns_none": {
        "description": "Uses the value of list.sort() (assigns it, returns it, iterates over it). list.sort() sorts in place and returns None.",
        "syntax": False,
        "pattern": r"\.sort\(",
        "feedback": "list.sort() sorts the list in place and returns None, so this line ends up using None instead of a sorted list.",
    },
    "sorted_discarded": {
        "description": "Calls sorted(...) as a statement without storing or using the new list it returns.",
        "syntax": False,
        "pattern": r"\bsorted\(",
        "feedback": "sorted() returns a new list and leaves the original unchanged, so calling it without using the result has no effect.",
    },
    "wrong_sort_name": {
        "description": "Calls a sorting function that does not exist under that name, e.g. sort(x) or x.sorted().",
        "syntax": False,
        "pattern": r"(?<![.\w])sort\(|\.sorted\(",
        "feedback": "This is not a valid way to call either of Python's sorting functions.",
    },
    "missing_sort": {
        "description": "Uses the data in its original order where the task needs it sorted.",
        "syntax": False,
        "pattern": None,
        "feedback": "Nothing sorts the values here, so they are used in their original order.",
    },
    "missing_colon_def": {
        "description": "A def header without its closing colon.",
        "syntax": True,
        "pattern": r"^\s*def\b.*[^:\s]\s*$",
        "feedback": "A function header must end with a colon.",
    },
    "missing_colon_block": {
        "description": "An if/elif/else/for/while header without its closing colon.",
        "syntax": True,
        "pattern": r"[^:\s]\s*$",
        "feedback": "The header of an if, for, or while block must end with a colon.",
    },
    "assign_in_condition": {
        "description": "Uses = (assignment) where a comparison such as == is needed.",
        "syntax": True,
        "pattern": r"(?<![=!<>])=(?!=)",
        "feedback": "A single = is assignment, which cannot be used to compare two values.",
    },
    "unclosed_bracket": {
        "description": "Unbalanced parentheses, brackets, or quotes.",
        "syntax": True,
        "pattern": None,
        "feedback": "A bracket, parenthesis, or quote on this line is never closed.",
    },
    "wrong_comparison": {
        "description": "A comparison that is negated, reversed, or uses the wrong operator.",
        "syntax": False,
        "pattern": r"==|!=|<=|>=|<|>|\bnot\b|\bin\b|\bis\b",
        "feedback": "The comparison on this line tests something different from what is needed.",
    },
    "accumulator_overwritten": {
        "description": "Replaces an accumulator on each pass instead of adding to it (= where +=, append, or extend is needed). In a solution, the analogous line is the one that adds to the accumulator.",
        "syntax": False,
        "pattern": r"=",
        "feedback": "This replaces the collected value on every pass instead of adding to it.",
    },
    "wrong_return": {
        "description": "Returns the wrong thing: a different variable, unsorted data, or a value of the wrong type.",
        "syntax": False,
        "pattern": r"\breturn\b",
        "feedback": "This returns something other than the value the function is supposed to produce.",
    },
    "missing_return": {
        "description": "Computes the answer but never returns it, or prints it instead.",
        "syntax": False,
        "pattern": None,
        "feedback": "The result is never returned from the function.",
    },
    "wrong_index_or_slice": {
        "description": "An off-by-one or otherwise wrong index, slice, or range bound.",
        "syntax": False,
        "pattern": r"\[|range\(",
        "feedback": "The index, slice, or range bound here selects the wrong elements.",
    },
    "wrong_sort_order": {
        "description": "Sorts in the wrong direction: descending where ascending is needed, or the other way round.",
        "syntax": False,
        "pattern": r"sort|reverse",
        "feedback": "This puts the values in the opposite order from what is needed.",
    },
    "wrong_initial_value": {
        "description": "Starts an accumulator or result from the wrong value, e.g. total = 1 or result = None.",
        "syntax": False,
        "pattern": r"=",
        "feedback": "The starting value on this line makes the final result wrong.",
    },
    "wrong_variable": {
        "description": "Uses the wrong variable: the index instead of the element, the input instead of the result, and so on.",
        "syntax": False,
        "pattern": None,
        "feedback": "This line uses a different value from the one that is needed here.",
    },
    "wrong_operator": {
        "description": "Uses the wrong arithmetic or boolean operator, e.g. + for -, / for %, and for or.",
        "syntax": False,
        "pattern": None,
        "feedback": "The operator on this line computes something different from what is needed.",
    },
    "wrong_indentation": {
        "description": "A statement at the wrong nesting level (e.g. return inside the loop), or an IndentationError.",
        "syntax": None,
        "pattern": None,
        "feedback": "This line is at the wrong indentation level for what it needs to do.",
    },
    "undefined_name": {
        "description": "Uses a variable or function name that is not defined (a typo or the wrong name).",
        "syntax": False,
        "pattern": None,
        "feedback": "This line uses a name that has not been defined.",
    },
    "other": {
        "description": "A real mistake that none of the kinds above describes. The label must name it.",
        "syntax": None,
        "pattern": None,
        "feedback": "This line does not do what the function needs at this point.",
    },
}
# Syntax errors come from CPython alone; the model reports logic errors only.
CPYTHON_OWNED = {kind for kind, spec in TAXONOMY.items() if spec["syntax"] is True}
COLON_KINDS = {
    "missing_colon_def",
    "missing_colon_block",
}  # the one syntax error with an unambiguous repair


def _taxonomy_text(kinds):
    return "\n".join(f"- {k}: {TAXONOMY[k]['description']}" for k in kinds)


PROFILE_PROMPT = f"""You analyse a student's attempt at a short Python function in an
introductory course. You receive the task, the student's code, the syntax errors
CPython reported (these are already recorded), and the unit tests the code is
graded against.

Fill the fields in this order.

1. "analysis": trace the code by hand on two concrete inputs taken from the
   tests, chosen so that their expected results differ, and state what the code
   returns or raises for each and what was expected. If syntax errors were
   reported, imagine each one fixed and trace the rest anyway: other lines can
   still be wrong.

2. "code_is_correct": true only if no syntax error was reported and your trace
   gives the expected result on every test. Many different correct solutions
   exist; code that differs from how you would write it is not wrong.

3. "mistakes": empty if code_is_correct is true. Otherwise one entry per
   distinct root-cause mistake:
   - "kind": the best-fitting id from the list below. Use "other" only when
     none fits.
   - "label": a few words naming the specific construct and error.
   - "line": the single offending line, copied character for character from
     the student's code.
   - "why": one sentence on what goes wrong.
   - "failing_example": a concrete call, what the code returns or raises for
     it, and what was expected. No example, no mistake.

Kinds:
{_taxonomy_text([k for k in TAXONOMY if k not in CPYTHON_OWNED])}

Rules:
- Logic errors are the main target: code that runs, or would run once its
  syntax is fixed, but computes the wrong thing. Look for every one of them,
  whether or not syntax errors were reported.
- Syntax errors are recorded from CPython's report. Never list a syntax error
  yourself, under any kind.
- Root causes only: if `s = lst.sort()` stores None, a later `return lst == s`
  is a consequence, not a second mistake.
- No style, naming, efficiency, or edge cases the tests do not cover.
- At most five mistakes.
"""

MAP_PROMPT = """You write a distractor block for a Parsons problem. Students arrange given
lines into a working function; a distractor is a wrong line offered beside the
correct one. This student earlier attempted a DIFFERENT problem and made the
mistake described. Decide whether this problem's reference solution has a line
where the same mistake would naturally occur, and if so write that line with the
mistake in it.

You receive the task, the reference solution as tagged lines, and one mistake:
its kind and what that kind means, the student's own offending line, and why it
was wrong.

Fill the fields in this order:
- "reasoning": at most 25 words. Which solution line uses the same construct,
  or why none does.
- "for_tag": the tag of the solution line the distractor replaces, or "" if no
  line fits.
- "block": the distractor line, or "".
- "form": "same_form" if the distractor has the same shape as the student's
  line (both assign the result of .sort()); "same_misconception" if it shows
  the same misunderstanding in a different shape (the student assigned it, the
  distractor iterates over it); "none" if there is no distractor.
- "breaks_how": a concrete input for which the solution with this line
  substituted returns a wrong result or raises, and what happens. "" if none.
- "feedback": one sentence to the student on why the line is wrong. Do not say
  what the correct line is; do not mention tests, tags, or their earlier code.
  "" if none.

Rules:
1. Change only the part of the solution line that carries the mistake. Keep
   everything else, including identifier names and a trailing colon, exactly as
   in the solution.
2. The distractor must make the function wrong. If the substituted program
   still returns correct results for every input, it is a correct alternative:
   answer with for_tag "".
3. Do not introduce an error the student did not make. A mistake that is not a
   syntax error must leave the program syntactically valid.
4. Prefer "same_form" when the solution offers it. Answer "" rather than force
   the mistake onto an unrelated line.

Example. Mistake kind sort_returns_none, student's line "s = lst.sort()".
Solution tag 3 is "for num in sorted(nums):". Answer: for_tag "3", block
"for num in nums.sort():", form "same_misconception".

Example. Mistake kind accumulator_overwritten, student's line
"total = int_list[i]". Solution tag 4 is "flattened_list.extend(sublist)".
Answer: for_tag "4", block "flattened_list = sublist", form "same_form".
"""

PROFILE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["analysis", "code_is_correct", "mistakes"],
    "properties": {
        "analysis": {"type": "string"},
        "code_is_correct": {"type": "boolean"},
        "mistakes": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["kind", "label", "line", "why", "failing_example"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": [k for k in TAXONOMY if k not in CPYTHON_OWNED],
                    },
                    "label": {"type": "string"},
                    "line": {"type": "string"},
                    "why": {"type": "string"},
                    "failing_example": {"type": "string"},
                },
            },
        },
    },
}

MAP_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["reasoning", "for_tag", "block", "form", "breaks_how", "feedback"],
    "properties": {
        "reasoning": {"type": "string"},
        "for_tag": {"type": "string"},
        "block": {"type": "string"},
        "form": {"type": "string", "enum": ["same_form", "same_misconception", "none"]},
        "breaks_how": {"type": "string"},
        "feedback": {"type": "string"},
    },
}


# ---------------------------------------------------------------------------------
# Model access
# ---------------------------------------------------------------------------------


def api_key(server_files_course_path):
    """The key comes from an env var, else a git-ignored file in serverFilesCourse."""
    key = os.environ.get("OPENAI_API_KEY")
    if key:
        return key.strip()
    path = os.path.join(server_files_course_path, "secrets", "openai_api_key.txt")
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return ""


def _call_model(key, system, schema, user_payload):
    """One OpenAI chat completion constrained to `schema` (structured outputs)."""
    body = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(user_payload, indent=1)},
        ],
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "result", "strict": True, "schema": schema},
        },
    }
    req = urllib.request.Request(
        API_URL,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={"content-type": "application/json", "authorization": f"Bearer {key}"},
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_S) as resp:
        message = json.load(resp)["choices"][0]["message"]
    if message.get("refusal"):
        return {}
    return json.loads(message["content"])


def _safe_many(calls):
    """Run model calls in parallel under one shared deadline. Returns one
    (result, error) per call, in order. Never raises.

    urllib's timeout does not cover DNS resolution and PrairieLearn kills the
    phase after 10 s, so calls run in worker threads and any that has not
    returned by the deadline is abandoned. One slow call does not sink the rest."""
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(calls)))
    futures = [pool.submit(call) for call in calls]
    deadline = time.monotonic() + REQUEST_TIMEOUT_S
    out = []
    for future in futures:
        try:
            out.append((
                future.result(timeout=max(0.0, deadline - time.monotonic())) or {},
                "",
            ))
        except concurrent.futures.TimeoutError:
            out.append(({}, f"model call timed out after {REQUEST_TIMEOUT_S}s"))
        except urllib.error.HTTPError as e:
            out.append((
                {},
                f"HTTP {e.code}: {e.read()[:200].decode('utf-8', 'replace')}",
            ))
        except Exception as e:  # network, malformed JSON
            out.append(({}, f"{type(e).__name__}: {e}"[:200]))
    pool.shutdown(wait=False)
    return out


def _safe(call):
    return _safe_many([call])[0]


# ---------------------------------------------------------------------------------
# Stage 1: acquire mistakes from a submission
# ---------------------------------------------------------------------------------


def _mistake(kind, line, why, example, label=""):
    return {
        "kind": kind,
        "label": label[:60],
        "line": line.strip()[:100],
        "why": why[:160],
        "example": example[:140],
    }


def _classify_syntax_error(err, line):
    if isinstance(err, IndentationError):
        return "wrong_indentation"
    msg = err.msg or ""
    if msg.startswith("expected ':'"):
        return (
            "missing_colon_def"
            if line.lstrip().startswith("def")
            else "missing_colon_block"
        )
    if "Maybe you meant '=='" in msg or msg.startswith("cannot assign to"):
        return "assign_in_condition"
    if (
        "was never closed" in msg
        or "unmatched" in msg
        or "unterminated" in msg
        or "does not match opening" in msg
    ):
        return "unclosed_bracket"
    return "other"


def syntax_mistakes(source):
    """Syntax errors exactly as CPython reports them.

    A missing colon has one unambiguous repair, so it is repaired and parsing
    continues: every missing colon is found, not just the first. Any other
    syntax error ends the scan, because guessing a repair could invent errors."""
    lines = source.splitlines()
    found = []
    for _ in range(MAX_SYNTAX_PASSES):
        try:
            ast.parse("\n".join(lines))
            break
        except SyntaxError as err:
            idx = (err.lineno or 0) - 1
            if not 0 <= idx < len(lines):
                break
            text = lines[idx]
            kind = _classify_syntax_error(err, text)
            found.append(
                _mistake(
                    kind,
                    text,
                    f"line {err.lineno}: {err.msg}",
                    f"SyntaxError: {err.msg}",
                    label=f"syntax error: {err.msg}" if kind == "other" else "",
                )
            )
            if kind in COLON_KINDS and not text.rstrip().endswith(":"):
                lines[idx] = text.rstrip() + ":"
                continue
            break
        except (ValueError, RecursionError):
            break
    return found


def _accept_mistakes(raw, source, syntax_lines=()):
    """Keep only model-reported mistakes that survive the deterministic checks.
    `syntax_lines` are lines CPython already reported. Returns (kept, rejected)
    so the rejection rate can be studied."""
    code_lines = {line.strip() for line in source.splitlines()}
    kept, rejected = [], []
    for m in raw or []:
        kind, line = str(m.get("kind", "")), str(m.get("line", "")).strip()
        label = str(m.get("label", "")).strip()
        example = str(m.get("failing_example", "")).strip()

        reason = None
        if kind not in TAXONOMY or kind in CPYTHON_OWNED:
            reason = "kind not reportable by the model"
        elif line in syntax_lines:
            reason = "that line's error is already recorded from CPython"
        elif line not in code_lines:
            reason = "line is not verbatim in the submission"
        elif not example:
            reason = "no failing example"
        elif kind == "other" and not label:
            reason = "'other' without a label"

        if reason:
            rejected.append({"kind": kind, "line": line[:100], "reason": reason})
        else:
            pattern = TAXONOMY[kind]["pattern"]
            if pattern and not re.search(pattern, line):
                # Real mistake, wrong kind: keep it, but do not let it count as that kind.
                label, kind = label or kind, "other"
            kept.append(
                _mistake(kind, line, str(m.get("why", "")).strip(), example, label)
            )
    return kept, rejected


def profile(*, source, spec, tests, key):
    """Mistakes in one submission. Returns (mistakes, info) where info carries the
    model's verdict, its trace, what was rejected, and any error."""
    deterministic = syntax_mistakes(source)
    info = {"code_is_correct": None, "analysis": "", "rejected": [], "error": ""}
    if not key:
        info["error"] = (
            "no API key configured; only CPython syntax errors were recorded"
        )
        return deterministic, info

    payload = {
        "task": spec,
        "student_code": source,
        "python_syntax_errors": [m["why"] for m in deterministic],
        "unit_tests": tests,
    }
    result, info["error"] = _safe(
        lambda: _call_model(key, PROFILE_PROMPT, PROFILE_SCHEMA, payload)
    )
    info["code_is_correct"] = result.get("code_is_correct")
    info["analysis"] = str(result.get("analysis", ""))[:600]

    modelled = []
    if not result.get("code_is_correct"):
        # The model's own verdict wins: if it judged the code correct, anything it
        # listed anyway is discarded. CPython's syntax errors stand regardless.
        modelled, info["rejected"] = _accept_mistakes(
            result.get("mistakes"), source, {m["line"] for m in deterministic}
        )

    seen, mistakes = set(), []
    for m in deterministic + modelled:
        if (m["kind"], m["line"]) not in seen:
            seen.add((m["kind"], m["line"]))
            mistakes.append(m)
    return mistakes, info


def _collection_key(m):
    return m["kind"] if m["kind"] != "other" else "other:" + m["label"].lower()


def merge(existing, new, origin):
    """Fold one submission's mistakes into the collection: one entry per kind,
    newest first, `count` = number of submissions that showed it, `origins` =
    the questions it appeared in. Trimmed to fit shared state."""
    old = {_collection_key(m): m for m in existing}
    merged, seen = [], set()
    for m in new:
        key = _collection_key(m)
        if key in seen:
            continue  # two lines of one kind in one submission count once
        seen.add(key)
        prior = old.get(key, {})
        origins = list(dict.fromkeys([origin, *prior.get("origins", [])]))[:4]
        merged.append({
            **m,
            "origins": origins,
            "count": int(prior.get("count", 0)) + 1,
        })
    merged += [m for m in existing if _collection_key(m) not in seen]
    merged = merged[:MAX_MISTAKES]
    while len(dump(merged).encode()) > MAX_STATE_BYTES:
        merged.pop()
    return merged


def record_submission(
    data, *, spec, origin, state="mistakes", file_name="student_code.py"
):
    """Call from a write-code question's parse(). Profiles this submission and
    merges its mistakes into the shared collection. `origin` names the question."""
    source = ""
    for f in data["submitted_answers"].get("_files", []):
        if f.get("name") == file_name:
            source = base64.b64decode(f["contents"]).decode("utf-8", "replace")
    if not source.strip():
        return

    shared = data["shared_state"][state]
    hashes = load(shared["hashes"], {})
    digest = hashlib.sha1(source.strip().encode()).hexdigest()[:12]
    if hashes.get(origin) == digest:
        # Resubmitting unchanged code is not a new occurrence and needs no model call.
        data["submitted_answers"]["_ai_mistakes"] = {
            "skipped": "identical to the previous submission"
        }
        return

    try:
        with open(
            os.path.join(data["options"]["question_path"], "tests", "test_student.py")
        ) as f:
            tests = f.read()
    except OSError:
        tests = ""

    key = api_key(data["options"]["server_files_course_path"])
    new_items, info = profile(source=source, spec=spec, tests=tests, key=key)
    merged = merge(load(shared["items"], []), new_items, origin)

    shared["items"] = dump(merged)
    shared["hashes"] = dump({**hashes, origin: digest})
    shared["submitted"] = True

    # Kept with the submission so every attempt carries what was found and why.
    data["submitted_answers"]["_ai_mistakes"] = {
        "new": new_items,
        "merged_count": len(merged),
        **info,
    }


# ---------------------------------------------------------------------------------
# Stage 2: map the collection onto a Parsons solution
# ---------------------------------------------------------------------------------


def _program(solution, tag=None, block=None):
    return (
        "\n".join(
            "    " * indent + (block if t == tag else line)
            for t, indent, line in solution
        )
        + "\n"
    )


def _parses(source):
    try:
        ast.parse(source)
        return True
    except (SyntaxError, ValueError, RecursionError):
        return False


def _line_ast(line):
    """AST of a single solution line, or None if it does not parse on its own."""
    src = line.strip()
    if src.endswith(":"):
        src += "\n    pass"
    try:
        return ast.dump(ast.parse(src))
    except (SyntaxError, ValueError, RecursionError):
        return None


def _gives_away(feedback, correct, block):
    """True if the feedback names a word or comparison operator that only the
    correct line contains, i.e. it tells the student the fix."""

    def tokens(s):
        return set(re.findall(r"[A-Za-z_]\w*|[=!<>]=|[<>]", s))

    for token in tokens(correct) - tokens(block):
        if token[0].isalpha() or token[0] == "_":
            if re.search(rf"\b{re.escape(token)}\b", feedback):
                return True
        elif token in feedback:
            return True
    return False


def _check_generated(decision, mistake, solution):
    """Static checks on one model decision. Returns (distractor, None) or (None, reason)."""
    correct = {tag: line.strip() for tag, _indent, line in solution}
    tag, block = (
        str(decision.get("for_tag", "")),
        str(decision.get("block", "")).strip(),
    )
    kind = mistake["kind"]

    if not tag or not block:
        return None, "no analogous line: " + str(decision.get("reasoning", ""))[:160]
    if tag not in correct:
        return None, f"unknown tag {tag!r}"
    if "\n" in block:
        return None, "more than one line"
    if block in correct.values():
        return None, "identical to a solution line"
    tree = _line_ast(block)
    if tree is not None and tree == _line_ast(correct[tag]):
        return None, "differs from the solution line only in spacing or quoting"
    if not str(decision.get("breaks_how", "")).strip():
        return None, "no input given for which it breaks"

    parses = _parses(_program(solution, tag, block))
    if TAXONOMY[kind]["syntax"] is True and parses:
        return None, "claims a syntax mistake but the program still parses"
    if TAXONOMY[kind]["syntax"] is False and not parses:
        return None, "introduces a syntax error the student did not make"

    feedback = str(decision.get("feedback", "")).strip()
    if not feedback or _gives_away(feedback, correct[tag], block):
        feedback = TAXONOMY[kind]["feedback"]
    return {
        "for_tag": tag,
        "block": block[:120],
        "feedback": feedback[:300],
        "kind": kind,
        "source": "llm",
        "form": str(decision.get("form", "")),
        "breaks_how": str(decision.get("breaks_how", ""))[:200],
    }, None


def map_to_target(*, mistakes, solution, spec, key):
    """Ask the model, once per mistake and in parallel, whether the mistake has
    an analogous line in `solution`, and check each answer statically.
    Returns one (distractor or None, outcome, detail, error) per mistake."""
    lines = [{"tag": t, "line": line} for t, _indent, line in solution]

    def call_for(m):
        payload = {
            "parsons_task": spec,
            "parsons_solution": lines,
            "student_mistake": {
                "kind": m["kind"],
                "kind_means": TAXONOMY[m["kind"]]["description"],
                "label": m["label"],
                "student_line": m["line"],
                "why": m["why"],
            },
        }
        return lambda: _call_model(key, MAP_PROMPT, MAP_SCHEMA, payload)

    results = []
    for m, (answer, error) in zip(
        mistakes, _safe_many([call_for(m) for m in mistakes]), strict=True
    ):
        if error or not answer:
            results.append((None, "unanswered", error or "no answer returned", error))
            continue
        distractor, reason = _check_generated(answer, m, solution)
        if distractor:
            results.append((distractor, "generated", distractor["block"], ""))
        else:
            results.append((
                None,
                "skipped" if reason.startswith("no analogous line") else "rejected",
                reason,
                "",
            ))
    return results


def build_parsons(data, *, solution, spec, authored, state="mistakes"):
    """Call from a Parsons question's generate(). Fills data["params"] with the
    correct blocks and the distractors.

    `solution` is a list of (tag, indent, line). `authored` is the question's
    hand-written distractors, each {"kind", "for_tag", "block", "feedback"} with
    `kind` from TAXONOMY. A collected mistake of that kind selects them; mistakes
    with no authored match go to the model; with nothing to personalise, all
    authored distractors are shown."""
    shared = data["shared_state"][state]
    collected = load(shared["items"], []) if shared["submitted"] else []
    # Logic mistakes first, then the most frequent; the sort is stable, so recency breaks ties.
    mistakes = sorted(
        collected,
        key=lambda m: (TAXONOMY[m["kind"]]["syntax"] is True, -int(m.get("count", 1))),
    )

    # 1. Candidate distractors per mistake: hand-written where the kind matches...
    candidates = [
        [
            {**a, "source": "authored", "form": "authored", "breaks_how": ""}
            for a in authored
            if a["kind"] == m["kind"]
        ]
        for m in mistakes
    ]
    outcome = [
        ("authored", "")
        if c
        else ("not asked", "beyond the per-question limit on model calls")
        for c in candidates
    ]

    # 2. ...and the model for the rest, highest priority first, a bounded number of them.
    ask = [i for i, c in enumerate(candidates) if not c][:MAX_MAP_CALLS]
    errors = []
    if ask:
        key = api_key(data["options"]["server_files_course_path"])
        if not key:
            errors.append("no API key configured")
            for i in ask:
                outcome[i] = ("unanswered", errors[0])
        else:
            answers = map_to_target(
                mistakes=[mistakes[i] for i in ask],
                solution=solution,
                spec=spec,
                key=key,
            )
            for i, (distractor, what, detail, error) in zip(ask, answers, strict=True):
                candidates[i] = [distractor] if distractor else []
                outcome[i] = (what, detail)
                if error and error not in errors:
                    errors.append(error)

    # 3. Fill the slots in mistake-priority order.
    chosen = []
    for i, options in enumerate(candidates):
        used = []
        for d in options:
            is_syntax = TAXONOMY[d["kind"]]["syntax"] is True
            full = (
                len(chosen) >= MAX_DISTRACTORS
                or sum(1 for c in chosen if c["for_tag"] == d["for_tag"]) >= MAX_PER_TAG
                or (
                    is_syntax
                    and sum(1 for c in chosen if TAXONOMY[c["kind"]]["syntax"] is True)
                    >= MAX_SYNTAX_DISTRACTORS
                )
                or any(c["block"] == d["block"] for c in chosen)
            )
            if not full:
                chosen.append(d)
                used.append(d["block"])
        if options and not used:
            outcome[i] = ("over the limit", "; ".join(d["block"] for d in options))
        elif used:
            outcome[i] = (outcome[i][0], "; ".join(used))

    personalised = bool(chosen)
    if not chosen:
        chosen = [
            {**a, "source": "static", "form": "authored", "breaks_how": ""}
            for a in authored
        ][:MAX_DISTRACTORS]

    data["params"]["blocks"] = [
        {"tag": tag, "indent": indent, "ranking": n + 1, "text": line}
        for n, (tag, indent, line) in enumerate(solution)
    ]
    data["params"]["distractors"] = [
        {"for_tag": d["for_tag"], "block": d["block"], "feedback": d["feedback"]}
        for d in chosen
    ]
    # Everything below is frozen into the variant for later analysis.
    data["params"]["distractor_source"] = "personalised" if personalised else "static"
    data["params"]["distractor_audit"] = [
        {k: d[k] for k in ("block", "for_tag", "kind", "source", "form", "breaks_how")}
        for d in chosen
    ]
    data["params"]["mapping_decisions"] = [
        {"kind": m["kind"], "line": m["line"], "outcome": what, "detail": detail}
        for m, (what, detail) in zip(mistakes, outcome, strict=True)
    ]
    data["params"]["student_mistakes"] = mistakes
    data["params"]["llm_error"] = "; ".join(errors)


# ---------------------------------------------------------------------------------
# Shared-state (de)serialisation
# ---------------------------------------------------------------------------------


def load(state_string, default):
    try:
        value = json.loads(state_string)
        return value if isinstance(value, type(default)) else default
    except (TypeError, ValueError):
        return default


def dump(value):
    return json.dumps(value, separators=(",", ":"))
