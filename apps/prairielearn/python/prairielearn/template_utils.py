"""Utilities for rendering Mustache templates in the built-in elements.

```python
from prairielearn.template_utils import ...
```
"""

import os
from typing import Any

from mystace import MustacheRenderer

# Workers start fresh for each request. The zygote pre-populates this with the
# core templates so that forked workers inherit them.
_template_cache: dict[str, tuple[tuple[int, int], MustacheRenderer]] = {}


def load_template(path: str | os.PathLike[str]) -> MustacheRenderer:
    """Parse a Mustache template, reusing the cached result while the file is unchanged.

    Returns:
        The parsed template.
    """
    # Elements use paths relative to their own directory, so the path has to be
    # made absolute to be used as a cache key.
    path = os.path.abspath(path)
    stat = os.stat(path)
    file_version = (stat.st_mtime_ns, stat.st_size)
    cached = _template_cache.get(path)
    if cached is not None and cached[0] == file_version:
        return cached[1]

    with open(path, encoding="utf-8") as f:
        renderer = MustacheRenderer.from_template(f.read())
    _template_cache[path] = (file_version, renderer)
    return renderer


def render_template(path: str | os.PathLike[str], data: dict[str, Any]) -> str:
    """Render the Mustache template at the given path.

    Returns:
        The rendered template.
    """
    return load_template(path).render(data)
