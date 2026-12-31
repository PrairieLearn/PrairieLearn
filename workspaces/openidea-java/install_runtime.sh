#!/bin/bash
set -euxo pipefail

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gosu gzip nginx openjdk-25-jdk-headless tini
apt-get clean
rm -rf /var/lib/apt/lists/*
useradd --uid 1001 --create-home --shell /bin/bash openidea
mkdir -p /home/openidea/workspace /home/openidea/.openidea/config /opt/openidea/web
mkdir -p \
    /home/openidea/.cache/nginx/client_temp \
    /home/openidea/.cache/nginx/proxy_temp \
    /home/openidea/.cache/nginx/fastcgi_temp \
    /home/openidea/.cache/nginx/uwsgi_temp \
    /home/openidea/.cache/nginx/scgi_temp
chown -R openidea:openidea /home/openidea

case "$TARGETARCH" in
    amd64) arch=x86_64 ;;
    arm64) arch=aarch64 ;;
    *)
        echo "Unsupported architecture: $TARGETARCH" >&2
        exit 1
        ;;
esac

cd /tmp
archive="openidea-server-linux-${arch}.gz"
url="https://github.com/l0ng-ai/openidea/releases/download/v${OPENIDEA_VERSION}/${archive}"
curl -fsSL "$url" -o "$archive"
curl -fsSL "${url}.sha256" -o "${archive}.sha256"
sha256sum -c "${archive}.sha256"
gzip -dc "$archive" > /usr/local/bin/openidea-server
chmod 0755 /usr/local/bin/openidea-server
rm "$archive" "${archive}.sha256"

archive="java-analyzer-linux-${arch}.gz"
url="https://github.com/l0ng-ai/java-analyzer/releases/download/v${JAVA_ANALYZER_VERSION}/${archive}"
curl -fsSL "$url" -o "$archive"
curl -fsSL "${url}.sha256" -o "${archive}.sha256"
sha256sum -c "${archive}.sha256"
gzip -dc "$archive" > /usr/local/bin/java-analyzer
chmod 0755 /usr/local/bin/java-analyzer
rm "$archive" "${archive}.sha256"
