# The 2026-11-30 tag is the latest using Ubuntu 26.04 LTS (resolute) and Python
# 3.13. We are pinning to 3.13 until PrairieLearn/graders/vscode are all able to
# migrate to 3.14 safely as well.
FROM quay.io/jupyter/minimal-notebook:2026-11-30
ARG CACHEBUST=2026-09-15-14-09-16
LABEL com.prairielearn.workspace.home="/home/jovyan"
LABEL com.prairielearn.workspace.port="8080"
LABEL com.prairielearn.workspace.rewrite-url="false"

ENV XDG_DATA_HOME=/tmp/local/share
ENV XDG_CACHE_HOME=/tmp/cache
ENV XDG_CONFIG_HOME=/tmp/config
ENV JUPYTER_RUNTIME_DIR=/tmp/runtime
ENV JUPYTER_ALLOW_INSECURE_WRITES=true
ENV JUPYTER_CONFIG_DIR=/tmp/jupyter_config
ENV NPM_CONFIG_CACHE=/tmp/npm
ENV NO_UPDATE_NOTIFIER=true
ENV IPYTHONDIR=/tmp/ipython
ENV YARN_CACHE_FOLDER=/tmp/yarn_cache

USER root
COPY install.sh requirements.txt pl-gosu-helper.sh /
RUN /bin/bash /install.sh
COPY jupyter_server_config.py /etc/jupyter/

USER jovyan
# This is replicating the entrypoint that Jupyter had specified in their base
# image, but we inject our pl-gosu-helper.sh before the Jupyter start script.
# Jupyter chose to use tini for benefits like "reaping zombies and performing
# signal forwarding" (quoting from the tini GitHub page).
ENTRYPOINT ["tini", "-g", "--", "pl-gosu-helper.sh", "start.sh", "jupyter", "lab"]
