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

# Give Nginx a user-owned stdout pipe even when the container started as root.
nginx -g 'daemon off;' > >(cat) &
nginx_pid=$!

terminate_children() {
    kill -TERM "$openidea_pid" "$nginx_pid" 2> /dev/null || true
}
trap terminate_children TERM INT

status=0
wait -n "$openidea_pid" "$nginx_pid" || status=$?
terminate_children
wait "$openidea_pid" 2> /dev/null || true
wait "$nginx_pid" 2> /dev/null || true
exit "$status"
