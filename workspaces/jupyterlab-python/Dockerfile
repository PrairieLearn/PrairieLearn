FROM prairielearn/workspace-jupyterlab-base:latest
ARG CACHEBUST=2026-12-15-14-06-58

USER root
COPY install.sh requirements.txt /
RUN /bin/bash /install.sh

USER jovyan
