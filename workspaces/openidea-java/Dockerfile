FROM prairielearn/workspace-openidea-base:latest
ARG CACHEBUST=2026-12-31-12-22-38
ARG JAVA_ANALYZER_VERSION=0.3.40
ARG TARGETARCH

USER root
COPY install_runtime.sh /tmp/install_runtime.sh
RUN bash /tmp/install_runtime.sh && rm /tmp/install_runtime.sh

USER openidea
