# Python Directory

This directory contains all the shared python code. Elements can import from this directory to use shared code. You should not import from `test` or from `prairielearn.internal`, as they are not guaranteed to have a stable API.

Questions are executed with their working directory as the question. `zygote.py` (the runner for questions) adds its own working directory to Python's path, so any imports in this directory will be available to questions.

You can view [the documentation for the `prairielearn` module](https://docs.prairielearn.com/python-reference/) to view the available functions and classes available inside questions and elements.

## Naming and API boundaries

- Public API modules explicitly declare supported exports in `__all__`. Use a leading underscore for private helpers and aliases of implementation modules, such as `from prairielearn.internal.sympy import parser as _parser`.
- Within `prairielearn.internal`, use a leading underscore for module-local helpers. Names shared across modules, including types in shared interfaces, have no leading underscore. The `internal` package marks these names as unsupported for questions and elements.
- Prefer module-qualified calls to shared implementation helpers, such as `_parser.evaluate_with_source(...)` in a public API module. Preserve explicitly exported public types and classes.
- Tests may access private helpers without making them shared interfaces. Keep framework-required spellings, such as SymPy's `_print_Interval` methods.
