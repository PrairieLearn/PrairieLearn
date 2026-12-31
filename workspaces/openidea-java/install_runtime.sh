#!/bin/bash
set -euxo pipefail

apt-get update
apt-get install -y --no-install-recommends openjdk-25-jdk-headless
apt-get clean
rm -rf /var/lib/apt/lists/*

case "$TARGETARCH" in
    amd64) arch=x86_64 ;;
    arm64) arch=aarch64 ;;
    *)
        echo "Unsupported architecture: $TARGETARCH" >&2
        exit 1
        ;;
esac

cd /tmp
archive="java-analyzer-linux-${arch}.gz"
url="https://github.com/l0ng-ai/java-analyzer/releases/download/v${JAVA_ANALYZER_VERSION}/${archive}"
curl -fsSL "$url" -o "$archive"
curl -fsSL "${url}.sha256" -o "${archive}.sha256"
sha256sum -c "${archive}.sha256"
gzip -dc "$archive" > /usr/local/bin/java-analyzer
chmod 0755 /usr/local/bin/java-analyzer
rm "$archive" "${archive}.sha256"
