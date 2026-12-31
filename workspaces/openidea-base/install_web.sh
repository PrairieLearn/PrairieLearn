#!/bin/bash
set -euxo pipefail

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl python3 make g++
rm -rf /var/lib/apt/lists/*

mkdir -p /openidea
cd /openidea
curl -fsSL "https://github.com/l0ng-ai/openidea/archive/refs/tags/v${OPENIDEA_VERSION}.tar.gz" \
    | tar -xz --strip-components=1
corepack enable
corepack prepare pnpm@11 --activate
pnpm install --frozen-lockfile
pnpm build
