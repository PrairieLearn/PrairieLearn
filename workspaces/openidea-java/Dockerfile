ARG OPENIDEA_VERSION=0.1.64
ARG JAVA_ANALYZER_VERSION=0.3.40

FROM node:22-bookworm-slim AS openidea-web
ARG OPENIDEA_VERSION

COPY install_web.sh /tmp/install_web.sh
RUN bash /tmp/install_web.sh && rm /tmp/install_web.sh

FROM ubuntu:26.04
ARG OPENIDEA_VERSION
ARG JAVA_ANALYZER_VERSION
ARG TARGETARCH
ARG CACHEBUST=2026-12-30

LABEL com.prairielearn.workspace.home="/home/openidea/workspace"
LABEL com.prairielearn.workspace.port="8080"
LABEL com.prairielearn.workspace.rewrite-url="false"

ENV OPENIDEA_HOST=127.0.0.1
ENV OPENIDEA_PORT=8081
ENV OPENIDEA_WORKSPACE_DIR=/home/openidea/workspace
ENV OPENIDEA_WEB_DIR=/opt/openidea/web
ENV OPENIDEA_SERVER_HOME=/home/openidea/.openidea

COPY install_runtime.sh /tmp/install_runtime.sh
RUN bash /tmp/install_runtime.sh && rm /tmp/install_runtime.sh

COPY --from=openidea-web /openidea/dist/ /opt/openidea/web/
COPY --chown=openidea:openidea settings.toml /home/openidea/.openidea/config/settings.toml
COPY nginx.conf /etc/nginx/nginx.conf
COPY --chmod=0755 --chown=root:root pl-gosu-helper.sh /usr/local/bin/
COPY --chmod=0755 start-workspace.sh /usr/local/bin/start-workspace.sh

WORKDIR /home/openidea/workspace
USER openidea
EXPOSE 8080
ENTRYPOINT ["tini", "--", "/usr/local/bin/pl-gosu-helper.sh", "/usr/local/bin/start-workspace.sh"]
