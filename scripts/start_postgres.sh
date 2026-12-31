#!/bin/bash

export PGDATA=${PGDATA:=/var/postgres}

if [[ -z "$1" ]]; then
    ACTION=start
else
    ACTION=$1
fi

# Postgres is provided externally; exit with no action.
if [[ -n "$PGHOST" ]]; then
    exit 0
fi

# if we are trying to start but postgres is already running, exit with no action
if [[ "$ACTION" == "start" ]]; then
    if pg_isready -q; then
        exit
    fi
fi

mkdir -p $PGDATA
chown -f postgres:postgres $PGDATA
su postgres -c 'pg_ctl status' > /dev/null 2>&1
if [[ $? == 4 ]]; then
    echo "Making new postgres database at ${PGDATA}"
    if ! INITDB_OUTPUT=$(su postgres -c "initdb" 2>&1); then
        echo "$INITDB_OUTPUT" >&2
        echo "Failed to initialize postgres database at ${PGDATA}" >&2
        exit 1
    fi
    INITIALIZED_CLUSTER=true
    ACTION=start
fi

if ! su postgres -c "pg_ctl --silent --log=${PGDATA}/postgresql.log ${ACTION}"; then
    tail -n 20 "${PGDATA}/postgresql.log" >&2
    exit 1
fi

if [[ "$ACTION" == "start" ]]; then
    # wait for postgres to accept connections
    until pg_isready -q; do sleep 1; done
fi

if [[ "$INITIALIZED_CLUSTER" == true ]]; then
    su postgres -c "createuser -s root"
fi
