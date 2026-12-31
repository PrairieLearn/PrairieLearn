FROM prairielearn/workspace-vscode-base:latest
ARG CACHEBUST=2026-09-15-14-09-16

# Ensure that running Python in the container will use the correct Python version.
ENV PATH="/home/coder/.venv/bin:$PATH"

# - Ensure that all `uv` commands compile Python source files to bytecode.
# - Ensure that all `uv` commands do not use any caching.
ENV UV_COMPILE_BYTECODE=1 UV_NO_CACHE=1

USER root
WORKDIR "/"

RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev graphviz graphviz-dev libgvplugin-neato-layout-dev libgvplugin-gd-dev libgvplugin-pango-dev \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* \
    # Install uv
    && curl -LO https://astral.sh/uv/install.sh \
    && UV_INSTALL_DIR=/usr/local/bin sh /install.sh && rm /install.sh

# This is a prerequisite for the VS Code extensions in the following steps.
USER coder
WORKDIR "/home/coder"

# Create the virtual environment and use it instead of the code-server image's default Python.
RUN uv venv --python-preference managed --python 3.13 /home/coder/.venv \
    && /home/coder/.venv/bin/python -c 'import json, pathlib; \
    path = pathlib.Path("/home/coder/.local/share/code-server/User/settings.json"); \
    settings = json.loads(path.read_text()); \
    settings["python.defaultInterpreterPath"] = "/home/coder/.venv/bin/python"; \
    path.write_text(json.dumps(settings, indent=2) + "\n")'

COPY requirements.txt /home/coder/requirements.txt
# Use system Graphviz to avoid bundled font and rendering regressions.
# PyGraphviz omits Ubuntu's ARM plugin path; set it for linking and runtime.
RUN graphviz_libdir="/usr/lib/$(gcc -print-multiarch)/graphviz" \
    && LDFLAGS="-L${graphviz_libdir} -Wl,-rpath,${graphviz_libdir}" \
    uv pip install --no-binary pygraphviz -r /home/coder/requirements.txt

# After installing Python we install some VS Code extensions.
USER coder
RUN code-server --disable-telemetry --force \
    # vscode support for python, including debugger
    --install-extension ms-python.python \
    # auto-fix indentation for multiline contexts
    --install-extension KevinRose.vsc-python-indent \
    # vscode support for python environments (installed as optional dependency of ms-python.python, but we don't want it)
    && code-server --disable-telemetry --force --uninstall-extension ms-python.vscode-python-envs \
    # Clear the extension cache to reduce image size.
    && rm -rf /home/coder/.local/share/code-server/CachedExtensionVSIXs

WORKDIR "/home/coder/workspace"
