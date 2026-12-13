#!/bin/sh
export AGENT_BROWSER_EXECUTABLE_PATH="${AGENT_BROWSER_EXECUTABLE_PATH:-/usr/bin/chromium}"
export AGENT_BROWSER_ARGS="${AGENT_BROWSER_ARGS:---no-sandbox,--disable-gpu,--disable-dev-shm-usage,--disable-background-networking}"
export AGENT_BROWSER_SCREENSHOT_DIR="${AGENT_BROWSER_SCREENSHOT_DIR:-/workspace/session/home/.cache/screenshots}"
mkdir -p "$AGENT_BROWSER_SCREENSHOT_DIR"

# Wait for post-submit navigation, deferred MathJax typesetting, and fonts before captures.
cmd=""
session_arg=""
prev=""
help=""
for arg in "$@"; do
    if [ "$prev" = "--session" ]; then
        session_arg="--session=$arg"
        prev=""
        continue
    fi
    case "$arg" in
        --help | -h) help=1 ;;
        --session) prev="--session" ;;
        --session=*) session_arg="$arg" ;;
        -*) ;;
        *) [ -z "$cmd" ] && cmd="$arg" ;;
    esac
done

if [ -z "$help" ] && { [ "$cmd" = "screenshot" ] || [ "$cmd" = "snapshot" ]; }; then
    settle_js='Promise.race([Promise.resolve(window.MathJax?.startup?.promise).then(() => window.MathJax?.typesetPromise?.()).then(() => document.fonts?.ready), new Promise((r) => setTimeout(r, 3000))])'
    if [ -n "$session_arg" ]; then
        /opt/agent-browser/agent-browser "$session_arg" wait --load load > /dev/null 2>&1 || true
        /opt/agent-browser/agent-browser "$session_arg" eval "$settle_js" > /dev/null 2>&1 || true
    else
        /opt/agent-browser/agent-browser wait --load load > /dev/null 2>&1 || true
        /opt/agent-browser/agent-browser eval "$settle_js" > /dev/null 2>&1 || true
    fi
fi

exec /opt/agent-browser/agent-browser "$@"
