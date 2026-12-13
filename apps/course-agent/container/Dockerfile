FROM docker.io/cloudflare/sandbox:1.0.2 AS sandbox

# Cloudflare Containers run linux/amd64. The sandbox only runs Codex's app server, so it uses the
# release's app-server package: the server, its code-mode host, ripgrep, and bubblewrap. Update
# the version and checksum together; the checksum is the asset's digest on its GitHub release.
FROM debian:bookworm-slim AS codex
ADD --checksum=sha256:469687d392cf35359c4c1997f156724e08132fbb6ba128a6cc4b53dc276b869e \
  https://github.com/openai/codex/releases/download/rust-v0.167.1/codex-app-server-package-x86_64-unknown-linux-musl.tar.gz /tmp/codex.tgz
RUN mkdir /opt/codex && tar -xzf /tmp/codex.tgz -C /opt/codex

# Update the version and checksum together from the vercel-labs/agent-browser GitHub release.
FROM debian:bookworm-slim AS agent-browser
ADD --checksum=sha256:5eff2baaabb337ec728e4571ccfb228ad1fb6babce529fcaf7a6062fcdec6087 \
  https://github.com/vercel-labs/agent-browser/releases/download/v0.45.0/agent-browser-linux-x64 /opt/agent-browser/agent-browser
RUN chmod 0755 /opt/agent-browser/agent-browser

FROM debian:bookworm-slim
ARG CACHEBUST=2026-09-15-14-09-16
# Python with pandas and numpy lets the agent analyze course data. Agents often run `python`, so
# python-is-python3 provides it. tzdata provides timezone rules for converting UTC timestamps; the
# slim base image does not include them. e2fsprogs makes the workspace's ext4 image. chromium lets
# agent-browser render question previews through preview.internal in the offline sandbox.
# Without an identity, Git guesses one from the hostname with a DNS lookup that times out in the
# offline sandbox, stalling every command that writes a commit or reflog (about 28 s per clone).
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep jq procps zstd tini poppler-utils e2fsprogs \
    chromium fontconfig fonts-liberation python3 python-is-python3 python3-pandas python3-numpy tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system user.name "PrairieLearn" \
  && git config --system user.email "course-agent@prairielearn.com" \
  && useradd --uid 1000 --user-group --shell /bin/bash agent \
  && mkdir -p /workspace /uploads \
  && chown agent:agent /workspace
COPY --from=codex /opt/codex /opt/codex
RUN ln -s /opt/codex/bin/codex-app-server /usr/local/bin/codex-app-server
COPY --from=agent-browser /opt/agent-browser/agent-browser /opt/agent-browser/agent-browser
RUN printf '%s\n' \
  '#!/bin/sh' \
  'export AGENT_BROWSER_EXECUTABLE_PATH="${AGENT_BROWSER_EXECUTABLE_PATH:-/usr/bin/chromium}"' \
  'export AGENT_BROWSER_ARGS="${AGENT_BROWSER_ARGS:---no-sandbox,--disable-gpu,--disable-dev-shm-usage,--disable-background-networking}"' \
  'export AGENT_BROWSER_SCREENSHOT_DIR="${AGENT_BROWSER_SCREENSHOT_DIR:-/workspace/session/home/.cache/screenshots}"' \
  'mkdir -p "$AGENT_BROWSER_SCREENSHOT_DIR"' \
  'exec /opt/agent-browser/agent-browser "$@"' \
  > /usr/local/bin/agent-browser \
  && chmod 0755 /usr/local/bin/agent-browser
COPY --from=sandbox /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY codex-config.toml /etc/course-agent/codex-config.toml
CMD ["/usr/bin/tini", "--", "sleep", "infinity"]
