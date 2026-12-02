"""Records which loop and accumulator misconceptions a submission shows.

Each misconception is a boolean in the `loopMisconceptions` shared-state object,
which the Parsons question in this assessment reads to choose its distractors.
All of them are detected from the code alone: two from the syntax errors Python
reports, and the rest from the code's syntax tree.
"""

import ast
import base64
import re

MAX_REPAIRS = 5


def parse_with_repairs(code: str) -> tuple[ast.Module | None, set[str]]:
    """Parses the code, repairing the syntax errors that have one obvious fix (a
    missing colon, or `=` used for comparison) so that the rest of the code can
    still be checked. Returns None for the tree if the code can't be repaired."""
    found: set[str] = set()
    lines = code.splitlines()
    for _ in range(MAX_REPAIRS):
        try:
            return ast.parse("\n".join(lines)), found
        except SyntaxError as e:
            if e.lineno is None or e.lineno > len(lines):
                break
            index = e.lineno - 1
            if e.msg == "expected ':'":
                found.add("missingColon")
                lines[index] = lines[index].rstrip() + ":"
            elif "Maybe you meant '=='" in e.msg:
                found.add("assignInCondition")
                lines[index] = re.sub(
                    r"(?<![=!<>:])=(?!=)", "==", lines[index], count=1
                )
            else:
                break
    return None, found


def detect_from_tree(tree: ast.Module) -> set[str]:
    found: set[str] = set()
    in_loop = {
        id(node)
        for loop in ast.walk(tree)
        if isinstance(loop, (ast.For, ast.While))
        for statement in loop.body
        for node in ast.walk(statement)
    }
    assigned_before_loop = {
        target.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Assign) and id(node) not in in_loop
        for target in node.targets
        if isinstance(target, ast.Name)
    }

    for node in ast.walk(tree):
        # `count = 1` in the loop replaces the count instead of adding to it.
        if isinstance(node, ast.Assign) and id(node) in in_loop:
            for target in node.targets:
                if (
                    isinstance(target, ast.Name)
                    and target.id in assigned_before_loop
                    and not any(
                        isinstance(n, ast.Name) and n.id == target.id
                        for n in ast.walk(node.value)
                    )
                ):
                    found.add("accumulatorOverwritten")
        # `count + 1` on its own line computes a value and discards it.
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.BinOp):
            found.add("resultNotStored")

    prints = any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "print"
        for node in ast.walk(tree)
    )
    returns_value = any(
        isinstance(node, ast.Return) and node.value is not None
        for node in ast.walk(tree)
    )
    if prints and not returns_value:
        found.add("printInsteadOfReturn")
    return found


def parse(data):
    code = "".join(
        base64.b64decode(f["contents"]).decode()
        for f in data["submitted_answers"].get("_files", [])
        if f["name"] == "student_code.py"
    )
    if not code.strip():
        return

    tree, found = parse_with_repairs(code)
    if tree is not None:
        found |= detect_from_tree(tree)

    # Misconceptions are only ever added, so a later correct submission doesn't
    # erase what an earlier one showed.
    for name in found:
        data["shared_state"]["misconceptions"][name] = True

    # Kept with the submission so instructors can see what was detected.
    data["submitted_answers"]["_misconceptions"] = sorted(found)
