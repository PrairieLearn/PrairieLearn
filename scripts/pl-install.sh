#!/bin/bash
set -ex

# If you need to rebuild this image without actually changing anything,
# add a dot to the following line:
# .

# Keep the image small: don't install documentation (this includes ~95 MB of
# TeX Live docs), weak dependencies, or non-English translations.
cat >> /etc/dnf/dnf.conf << EOF
tsflags=nodocs
install_weak_deps=False
EOF
echo '%_install_langs C:en:en_US:en_US.UTF-8' > /etc/rpm/macros.image-language-conf

dnf update -y

# Notes:
# - `gcc-c++` is needed to build the native bindings in `packages/bind-mount`
# - `libjpeg-devel` is needed by the Pillow package
# - `procps-ng` is needed for the `pkill` executable, which is used by `zygote.py`
# - `texlive` and `texlive-dvipng` are needed for matplotlib LaTeX labels
dnf -y install \
    bash-completion \
    gcc \
    gcc-c++ \
    git \
    graphviz \
    graphviz-devel \
    ImageMagick \
    libjpeg-devel \
    lsof \
    make \
    openssl \
    postgresql17 \
    postgresql17-server \
    postgresql17-contrib \
    procps-ng \
    valkey \
    tar \
    texlive \
    texlive-dvipng \
    texlive-type1cm \
    tmux

# Valkey uses different executable names than Redis. Symlink them to the names
# expected by the existing startup scripts.
ln -s /usr/bin/valkey-cli /usr/bin/redis-cli && ln -s /usr/bin/valkey-server /usr/bin/redis-server

echo "installing node via nvm"
git clone https://github.com/creationix/nvm.git /nvm
cd /nvm
git checkout "$(git describe --abbrev=0 --tags --match "v[0-9]*" "$(git rev-list --tags --max-count=1)")"
source /nvm/nvm.sh
export NVM_SYMLINK_CURRENT=true
nvm install 24
npm install -g 'pnpm@^12.17.0'
for f in /nvm/current/bin/*; do ln -s $f "/usr/local/bin/$(basename $f)"; done

echo "setting up postgres..."
# Don't create the database cluster here. `start_postgres.sh` creates it on
# first start, in the Dockerfile step that runs migrations. Creating it in this
# layer would make the image store its files twice, since migrations rewrite them.
mkdir /var/postgres && chown postgres:postgres /var/postgres
mkdir /var/run/postgresql && chown postgres:postgres /var/run/postgresql

echo "installing pgvector..."
dnf -y install postgresql17-server-devel
cd /tmp
git clone --branch v0.8.1 https://github.com/pgvector/pgvector.git
cd pgvector
# This Docker image will be built in GitHub Actions but must run on a variety
# of platforms, so we need to build it without machine-specific instructions.
# https://github.com/pgvector/pgvector/issues/130
# https://github.com/pgvector/pgvector/issues/143
make OPTFLAGS=""
make install
rm -rf /tmp/pgvector
dnf -y remove postgresql17-server-devel
dnf -y autoremove

echo "setting up uv + venv..."
cd /
curl -LO https://astral.sh/uv/install.sh
env UV_INSTALL_DIR=/usr/local/bin sh /install.sh && rm /install.sh

# Install Python outside of /root/ so it remains accessible after the
# executor's privilege drop to a non-root user (see #14197).
# UV_PYTHON_BIN_DIR adds a versioned symlink to the PATH, and the venv links
# straight to the install dir:
#   /usr/local/bin/python3.13     -> /opt/uv/python/*/bin/python3.13
#   /PrairieLearn/.venv/bin/python -> /opt/uv/python/*/bin/python3.13
UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_PYTHON_BIN_DIR=/usr/local/bin uv python install python3.13

# Clear various caches to minimize the final image size.
dnf clean all
nvm cache clear
npm cache clean --force
rm -rf /nvm/.git
