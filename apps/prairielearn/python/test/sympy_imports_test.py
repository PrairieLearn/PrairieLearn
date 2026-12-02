import ast
import subprocess
import sys
from importlib.util import resolve_name
from pathlib import Path

import prairielearn.sympy_utils as psu
import pytest
from prairielearn.internal.sympy import constants, errors, parser, types

_PYTHON_ROOT = Path(__file__).parent.parent
_PACKAGE_ROOT = _PYTHON_ROOT / "prairielearn"
_SYMPY_ROOT = _PACKAGE_ROOT / "internal" / "sympy"
_CORE_SOURCES = (
    *sorted(_SYMPY_ROOT.rglob("*.py")),
    _PACKAGE_ROOT / "internal" / "unicode_utils.py",
)
_CORE_MODULES = tuple(
    f"prairielearn.internal.sympy.{path.stem}"
    for path in sorted(_SYMPY_ROOT.glob("*.py"))
    if path.stem != "__init__"
)


def _imports_public_prairielearn_module(node: ast.AST, package: str) -> bool:
    if isinstance(node, ast.Import):
        names = [alias.name for alias in node.names]
    elif isinstance(node, ast.ImportFrom):
        names = [resolve_name("." * node.level + (node.module or ""), package)]
    else:
        return False
    return any(
        name == "prairielearn"
        or (
            name.startswith("prairielearn.")
            and not name.startswith("prairielearn.internal")
        )
        for name in names
    )


def _imports_internal_sympy_module(node: ast.AST) -> bool:
    if isinstance(node, ast.Import):
        return any(
            alias.name.startswith("prairielearn.internal.sympy") for alias in node.names
        )
    if not isinstance(node, ast.ImportFrom) or node.module is None:
        return False
    return node.module.startswith("prairielearn.internal.sympy")


@pytest.mark.parametrize(
    "modules",
    [
        ("prairielearn.sympy_utils", *_CORE_MODULES),
        (*reversed(_CORE_MODULES), "prairielearn.sympy_utils"),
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


@pytest.mark.parametrize("path", _CORE_SOURCES, ids=lambda path: path.name)
def test_core_sympy_modules_do_not_import_public_modules(path: Path) -> None:
    tree = ast.parse(path.read_text())
    package = "prairielearn." + ".".join(path.parent.relative_to(_PACKAGE_ROOT).parts)
    assert not any(
        _imports_public_prairielearn_module(node, package) for node in ast.walk(tree)
    )


def test_public_sympy_types_are_canonical() -> None:
    assert psu.SympyParseSuccess is types.SympyParseSuccess
    assert psu.SympyParseFailure is types.SympyParseFailure
    assert psu.SymbolicSubmissionParseSuccess is types.SymbolicSubmissionParseSuccess
    assert psu.BaseSympyError is errors.BaseSympyError
    assert psu.HasInvalidSymbolError is errors.HasInvalidSymbolError
    assert psu.CheckAST is parser.CheckAST
    assert psu._Constants is constants


def test_public_sympy_facade_has_no_function_local_internal_imports() -> None:
    source = (_PACKAGE_ROOT / "sympy_utils.py").read_text()
    tree = ast.parse(source)
    functions = (
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
    )
    assert not any(
        _imports_internal_sympy_module(node)
        for function in functions
        for node in ast.walk(function)
    )
