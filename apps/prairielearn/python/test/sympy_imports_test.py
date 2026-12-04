import ast
import subprocess
import sys
from graphlib import TopologicalSorter
from importlib.util import resolve_name
from pathlib import Path

import prairielearn.sympy_utils as psu
import pytest
from prairielearn.internal.sympy import constants, errors, types

_PYTHON_ROOT = Path(__file__).parent.parent
_PACKAGE_ROOT = _PYTHON_ROOT / "prairielearn"
_SYMPY_ROOT = _PACKAGE_ROOT / "internal" / "sympy"
_CORE_MODULES = tuple(
    f"prairielearn.internal.sympy.{path.stem}"
    for path in sorted(_SYMPY_ROOT.glob("*.py"))
    if path.stem != "__init__"
)


@pytest.mark.parametrize(
    "modules",
    [
        ("prairielearn.sympy_utils", *_CORE_MODULES),
        (*reversed(_CORE_MODULES), "prairielearn.sympy_utils"),
        (
            "prairielearn.internal.sympy.set_expression",
            *_CORE_MODULES,
            "prairielearn.sympy_utils",
        ),
    ],
)
def test_sympy_modules_import_in_fresh_process(modules: tuple[str, ...]) -> None:
    imports = "; ".join(f"import {module}" for module in modules)
    subprocess.run(
        [
            sys.executable,
            "-c",
            f"import sys; sys.path.insert(0, {_PYTHON_ROOT.as_posix()!r}); {imports}",
        ],
        check=True,
    )


def test_helper_import_graph_is_acyclic() -> None:
    module_paths: dict[str, Path] = {}
    for path in _PACKAGE_ROOT.rglob("*.py"):
        parts = path.relative_to(_PYTHON_ROOT).with_suffix("").parts
        module = ".".join(parts[:-1] if path.stem == "__init__" else parts)
        module_paths[module] = path

    dependencies: dict[str, set[str]] = {module: set() for module in module_paths}
    for module, path in module_paths.items():
        package = module if path.stem == "__init__" else module.rsplit(".", 1)[0]
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Import):
                dependencies[module].update(
                    alias.name for alias in node.names if alias.name in module_paths
                )
            elif isinstance(node, ast.ImportFrom):
                name = resolve_name("." * node.level + (node.module or ""), package)
                for alias in node.names:
                    imported_module = f"{name}.{alias.name}"
                    if imported_module in module_paths:
                        dependencies[module].add(imported_module)
                    elif name in module_paths:
                        dependencies[module].add(name)

    TopologicalSorter(dependencies).prepare()


def test_public_sympy_types_are_canonical() -> None:
    assert psu.SympyParseSuccess is types.SympyParseSuccess
    assert psu.SympyParseFailure is types.SympyParseFailure
    assert psu.SymbolicSubmissionParseSuccess is types.SymbolicSubmissionParseSuccess
    assert psu.BaseSympyError is errors.BaseSympyError
    assert psu.HasInvalidSymbolError is errors.HasInvalidSymbolError
    assert psu._Constants is constants
