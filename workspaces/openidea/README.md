# workspace-openidea

This image runs the OpenIDEA web IDE, with OpenJDK 25 and `java-analyzer`, as a PrairieLearn workspace. It uses OpenIDEA's `openidea-server --web` mode behind Nginx and serves the IDE on port `8080`. Nginx allows same-origin embedding in PrairieLearn's workspace frame while keeping OpenIDEA's other restrictive content security policy directives.

The workspace disables OpenIDEA's own authentication because PrairieLearn authorizes access to the workspace proxy. Do not expose the container port directly to untrusted networks. OpenIDEA still checks the request host behind the proxy; set `OPENIDEA_WEB_ALLOWED_HOSTS` in `workspaceOptions.environment` to a comma-separated list of PrairieLearn hostnames without schemes or ports, unless they are `localhost` or IP addresses.

The image includes OpenJDK 25 and the native `java-analyzer` language server, which OpenIDEA uses for Java code insight, run, and debug support. OpenIDEA's Java integration is built in, so no additional Java IDE plugin needs to be downloaded. These are available at startup without network access. Maven and Gradle have limited support for now.
