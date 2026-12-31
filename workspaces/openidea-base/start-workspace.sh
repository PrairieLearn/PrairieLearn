#!/bin/bash
set -euo pipefail

openidea-server \
    --web \
    --host "$OPENIDEA_HOST" \
    --port "$OPENIDEA_PORT" \
    --web-dir "$OPENIDEA_WEB_DIR" \
    --project "$OPENIDEA_WORKSPACE_DIR" \
    --home "$OPENIDEA_SERVER_HOME" \
    --no-auth &
openidea_pid=$!
nginx_pid=""

cleanup() {
    kill -TERM "$openidea_pid" 2> /dev/null || true
    if [[ -n "$nginx_pid" ]]; then
        kill -TERM "$nginx_pid" 2> /dev/null || true
    fi
    wait "$openidea_pid" 2> /dev/null || true
    if [[ -n "$nginx_pid" ]]; then
        wait "$nginx_pid" 2> /dev/null || true
    fi
}
trap 'cleanup' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Do not let the workspace host see Nginx until OpenIDEA is ready to serve requests.
deadline=$((SECONDS + 60))
until curl --fail --silent --noproxy '*' --max-time 1 http://127.0.0.1:8081/api/health > /dev/null; do
    if ! kill -0 "$openidea_pid" 2> /dev/null; then
        echo "OpenIDEA exited before becoming ready" >&2
        exit 1
    fi
    if ((SECONDS >= deadline)); then
        echo "Timed out waiting for OpenIDEA to become ready" >&2
        exit 1
    fi
    sleep 1
done

# Give Nginx a user-owned stdout pipe even when the container started as root.
nginx -g 'daemon off;' > >(cat) &
nginx_pid=$!

status=0
wait -n "$openidea_pid" "$nginx_pid" || status=$?
exit "$status"
