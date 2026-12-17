#!/bin/bash

# This script is specialized for the default Claude Code remote environment.

set -euo pipefail

# Only run in remote (Claude Code on the web) environments
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
    exit 0
fi

cd "$CLAUDE_PROJECT_DIR"

SETUP_DONE_MARKER="/tmp/.claude-session-setup-done"

# On resume, just ensure services are running.
if [ -f "$SETUP_DONE_MARKER" ]; then
    make start-postgres
    make start-redis
    exit 0
fi

apt-get update -qq
# The default remote environment ships with PostgreSQL 16. Enable the
# PostgreSQL Apt repository if Ubuntu doesn't provide the version we use.
if ! apt-cache show postgresql-18-pgvector > /dev/null 2>&1; then
    /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
fi
# start_postgres.sh initializes its own cluster in /var/postgres.
mkdir -p /etc/postgresql-common/createcluster.d
echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.d/prairielearn.conf
apt-get install -y -qq graphviz libgraphviz-dev postgresql-18 postgresql-18-pgvector

# Make PostgreSQL binaries available system-wide (needed by start_postgres.sh
# which runs commands as the postgres user via su).
# TODO: Once start_postgres.sh is updated to use `gosu`, we can remove this.
for bin in /usr/lib/postgresql/18/bin/*; do
    ln -sf "$bin" /usr/local/bin/
done

# Load nvm
. /opt/nvm/nvm.sh

# nvm is already installed in the default Claude Code environment, but we need to install Node.js 24.
nvm install 24
nvm alias default 24

npm install -g 'pnpm@^12.17.0'

# uv is already installed in the default Claude Code environment, but we need to update it to the latest version.
# Self-update w/o using pip fails: https://github.com/astral-sh/uv/issues/14016#issuecomment-2969548188
(cd /tmp && uv pip install --system --reinstall uv)

# Run commands independently for better timeout control
make python-deps
setup_succeeded=true
time timeout 120 pnpm install || setup_succeeded=false

# Start the support services.
make start-postgres
make start-redis
# Starting s3rver in the session startup hook causes issues, so we wait to start it until
# `make dev` is run.

# Playwright blocks downloads from within a remote Claude Code environment,
# so we need to symlink the already-installed version to the expected location.
PW_BROWSERS_JSON="$CLAUDE_PROJECT_DIR/node_modules/playwright-core/browsers.json"
if [ -f "$PW_BROWSERS_JSON" ]; then
    EXPECTED_REV=$(python3 -c "import json; bs=json.load(open('$PW_BROWSERS_JSON'))['browsers']; print(next(b['revision'] for b in bs if b['name']=='chromium-headless-shell'))")
    EXPECTED_DIR="$HOME/.cache/ms-playwright/chromium_headless_shell-$EXPECTED_REV"

    if [ ! -x "$EXPECTED_DIR/chrome-headless-shell-linux64/chrome-headless-shell" ]; then
        # Find the latest available installed chromium headless shell
        AVAILABLE_DIR=$(ls -d "$HOME/.cache/ms-playwright/chromium_headless_shell-"*/chrome-linux 2> /dev/null | sort -V | tail -1)
        if [ -n "$AVAILABLE_DIR" ]; then
            mkdir -p "$EXPECTED_DIR/chrome-headless-shell-linux64"
            for f in "$AVAILABLE_DIR"/*; do
                ln -sf "$f" "$EXPECTED_DIR/chrome-headless-shell-linux64/$(basename "$f")"
            done
            ln -sf "$AVAILABLE_DIR/headless_shell" "$EXPECTED_DIR/chrome-headless-shell-linux64/chrome-headless-shell"
        fi
    fi
fi

time timeout 120 make build || setup_succeeded=false

if [ "$setup_succeeded" = true ]; then
    touch "$SETUP_DONE_MARKER"
fi
