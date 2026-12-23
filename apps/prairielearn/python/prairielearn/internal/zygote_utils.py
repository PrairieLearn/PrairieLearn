import json
import os
import pathlib
from itertools import chain
from types import CodeType
from typing import Any

import mystace

import prairielearn as pl

PYTHON_PATH = pathlib.Path(__file__).parent.parent.parent.resolve()
CORE_ELEMENTS_PATH = (PYTHON_PATH.parent / "elements").resolve()

# Compiling a controller from source takes a few milliseconds, and workers
# start fresh for each request. The zygote pre-populates this with the core
# element controllers so that forked workers inherit them.
_compiled_file_cache: dict[str, tuple[tuple[int, int], CodeType]] = {}


def compile_file(path: str | os.PathLike[str]) -> CodeType:
    """Compile a Python file, reusing the cached result while the file is unchanged.

    Returns:
        The compiled code object.
    """
    path = os.fspath(path)
    stat = os.stat(path)
    file_version = (stat.st_mtime_ns, stat.st_size)
    cached = _compiled_file_cache.get(path)
    if cached is not None and cached[0] == file_version:
        return cached[1]

    with open(path, encoding="utf-8") as f:
        # Use `compile` to associate filename with code object, so the
        # filename appears in the traceback if there is an error:
        # https://stackoverflow.com/a/437857
        code = compile(f.read(), path, "exec")
    _compiled_file_cache[path] = (file_version, code)
    return code


def precompile_core_elements() -> None:
    """Populate the compile cache with every core element controller."""
    for info_path in CORE_ELEMENTS_PATH.glob("*/info.json"):
        with open(info_path, encoding="utf-8") as f:
            controller = json.load(f)["controller"]
        compile_file(info_path.parent / controller)


def preparse_core_templates() -> None:
    """Populate mystace's template cache with every core Mustache template."""
    for template_path in chain(
        CORE_ELEMENTS_PATH.glob("*/*.mustache"),
        pathlib.Path(__file__).parent.glob("*.mustache"),
    ):
        # Rendering is the only public way to populate the cache.
        with open(template_path, encoding="utf-8") as f:
            mystace.render_from_template(f.read(), {})


def safe_parse_int(int_str: str) -> int | float:
    """
    Parse a JSON string. If the string contains an integer that is too large,
    parse as a float instead. This ensures that we don't error out
    if the number is later re-serialized back to JSON.
    """
    equiv_int = int(int_str)
    if pl.is_int_json_serializable(equiv_int):
        return equiv_int

    return float(int_str)


def assert_all_integers_within_limits(item: Any) -> None:
    """
    Raise an exception if the input item contains any oversized integers.

    We consider an integer to be oversized if it cannot be losslessly parsed
    from JSON into a JavaScript number.

    Raises:
        ValueError: If any oversized integers are found in the input item.
    """
    item_stack = [item]

    while item_stack:
        next_item = item_stack.pop()

        if isinstance(next_item, int):
            if not pl.is_int_json_serializable(next_item):
                raise ValueError(
                    f"Data structure contains oversized integer: {next_item}"
                )

        elif isinstance(next_item, list):
            item_stack.extend(next_item)

        elif isinstance(next_item, dict):
            item_stack.extend(next_item.keys())
            item_stack.extend(next_item.values())


def get_module_function(mod: dict[str, Any], fcn: str) -> Any:
    if fcn not in mod:
        return None

    if not callable(mod[fcn]):
        return None

    # Special case: some people like to put `from sympy import *` in their Python
    # files. This makes SymPy's `test` function available in the module namespace,
    # which interferes with our usage of a `test(...)` function to test questions.
    #
    # Here, we check whether the `test` function in the module actually comes from the
    # module itself, which we can detect by checking whether its `__module__` attribute
    # is set to `None`. If it is not, we return `None` to indicate that there is no
    # valid `test` function in the module.
    #
    # We're deliberately only doing this check for the `test` function. It would make
    # sense to do it for others too, but we're not aware of issues with other function
    # names, and we want to minimize the risk of breaking existing code.
    if (
        fcn == "test"
        and hasattr(mod[fcn], "__module__")
        and mod[fcn].__module__ is not None
    ):
        return None

    return mod[fcn]
