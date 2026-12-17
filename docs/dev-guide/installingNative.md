# Running natively

This page describes the procedure to install and run PrairieLearn fully natively without using Docker. Certain features, such as external graders and workspaces, still require Docker. PrairieLearn supports native execution on macOS, Linux, and Windows inside [WSL 2](https://learn.microsoft.com/en-us/windows/wsl/install).

## Installation

- Install the prerequisites:
  - [Git](https://git-scm.com)
  - [Node.js 24](https://nodejs.org)
  - [pnpm 12.17 or newer in the 12.x series](https://pnpm.io)
  - [uv](https://docs.astral.sh/uv/) (Python version manager and package installer)
  - [PostgreSQL 18](https://www.postgresql.org)
  - [Redis 7](https://redis.io) or [Valkey](https://valkey.io)
  - [Graphviz](https://graphviz.org)
  - [d2](https://d2lang.com)
  - [pgvector](https://github.com/pgvector/pgvector)

If you already have an older PostgreSQL cluster, [upgrade it](https://www.postgresql.org/docs/18/upgrading.html) or start a fresh PostgreSQL 18 cluster. Make sure PostgreSQL 18 is the server listening on port 5432.

Most of these prerequisites can be installed using the package manager of your OS:

=== "Ubuntu (including WSL2)"

    On Ubuntu, use `apt` for the main prerequisites:

    ```sh
    sudo apt update
    sudo apt install git gcc g++ make libc6-dev graphviz libgraphviz-dev redis postgresql-common
    # Configure Postgres repository
    sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
    sudo apt install postgresql-18 postgresql-18-pgvector
    # Optional; needed only for some example questions that use LaTeX
    sudo apt install texlive texlive-latex-extra texlive-fonts-extra dvipng
    ```

    On Ubuntu 26.04, install the additional Graphviz plugin development packages required by PyGraphviz:

    ```sh
    sudo apt install libgvplugin-neato-layout-dev libgvplugin-gd-dev libgvplugin-pango-dev
    ```

    Make sure you start Postgres:

    ```sh
    sudo systemctl start postgresql.service
    ```

    > If the command above shows an error like `System has not been booted with systemd as init system` or `Failed to connect to bus`, the command above can be replaced with:
    >
    > ```sh
    > sudo service postgresql start
    > ```

    Install `uv` using the standalone installer:

    ```sh
    curl -LsSf https://astral.sh/uv/install.sh | sh
    source $HOME/.local/bin/env  # Add uv to PATH for current shell
    ```

    Node.js 24 is not available in the default Ubuntu repositories -- you can install it through [nvm](https://github.com/nvm-sh/nvm).

    ```sh
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
    source ~/.bashrc # or your shell's equivalent
    nvm install 24
    ```

    Install pnpm:

    ```sh
    npm install -g 'pnpm@^12.17.0'
    ```

    d2 can be installed through the install script:

    ```sh
    curl -fsSL https://d2lang.com/install.sh | sh -s --
    ```

    Check the server version and enable the pgvector extension:

    ```sh
    sudo -u postgres psql -p 5432 postgres -c "SHOW server_version;"
    sudo -u postgres psql postgres -c "CREATE EXTENSION IF NOT EXISTS vector;"
    ```

=== "macOS"

    On macOS, ensure you have installed the XCode command line tools:

    ```sh
    xcode-select --install
    ```

    The main prerequisites can be installed with [Homebrew](http://brew.sh/):

    ```sh
    brew install git graphviz postgresql@18 redis uv d2 node pgvector

    # Optional; needed only for some example questions that use LaTeX
    brew install texlive
    ```

    Start PostgreSQL and add its binaries to your path. Add the `export` line to your shell profile (for example, `~/.zshrc`) for future sessions.

    ```sh
    brew services start postgresql@18
    export PATH="$(brew --prefix postgresql@18)/bin:$PATH"
    psql -p 5432 postgres -c "SHOW server_version;"
    ```

    Homebrew initializes the database with your macOS username as the superuser. If the `postgres` role doesn't already exist, create it for PrairieLearn:

    ```sh
    createuser --superuser postgres
    ```

    Install pnpm:

    ```sh
    npm install -g 'pnpm@^12.17.0'
    ```

- Clone the latest code:

  ```sh
  git clone https://github.com/PrairieLearn/PrairieLearn.git
  cd PrairieLearn
  ```

- Install Python dependencies (this will automatically create a virtual environment at `.venv` if needed):

  ```sh
  make python-deps
  ```

- Install all dependencies and transpile local packages:

  ```sh
  make deps
  make e2e-deps
  ```

  The above command installs everything. Alternatively, you can run each step individually:

  ```sh
  pnpm install
  make build
  make python-deps
  make e2e-deps
  ```

On macOS, omit `sudo -u postgres` from the following commands.

- Ensure that your local `postgres` installation allows for local connections to bypass password authentication. First find the authentication configuration file with the command:

  ```sh
  sudo -u postgres psql postgres -c "SHOW hba_file;"
  ```

  The command above will list the path to a file named `pg_hba.conf` or something equivalent. As either root or the `postgres` user, edit the file listed by the command above, such that lines that correspond to localhost connections are set up with the `trust` method (do not change the other lines). If the last two lines already say "trust", no modifications are needed. This will typically be shown as:

  ```text
  # TYPE  DATABASE        USER            ADDRESS                 METHOD
  ...
  # IPv4 local connections:
  host    all             all             127.0.0.1/32            trust
  # IPv6 local connections:
  host    all             all             ::1/128                 trust
  ```

  You may need to restart the PostgreSQL server after changing the file above.

- Configure PostgreSQL to use the UTC timezone:

  ```sh
  sudo -u postgres psql postgres -c "ALTER SYSTEM SET timezone = 'UTC';"
  sudo -u postgres psql postgres -c "SELECT pg_reload_conf();"
  sudo -u postgres psql postgres -c "SHOW timezone;"
  ```

  The last command should return `UTC`.

## Configuration

If you have your own [PrairieLearn course repository](../requestCourse/index.md), you will need to create the file `PrairieLearn/config.json` with the path of your local course repository. If you need support for the in-browser file editor or file uploads, you should set `filesRoot`. If you need support for workspaces, you should provide a path to a directory into which temporary files will be saved. Here is a sample configuration:

```json title="config.json"
{
  "courseDirs": ["/Users/mwest/git/pl-tam212", "exampleCourse"],
  "filesRoot": "../filesRoot",
  "workspaceHostHomeDirRoot": "/tmp/workspace",
  "workspaceHomeDirRoot": "/tmp/workspace"
}
```

More information about the `config.json` can be found in the [server configuration](./configJson.md) documentation.

## Development

More information on the development workflow can be found in the [development quickstart](./quickstart.md) documentation.
