# workspace-openidea-base

This image runs the OpenIDEA web IDE as a PrairieLearn workspace. It uses OpenIDEA's `openidea-server --web` mode behind Nginx and serves the IDE on port `8080`. Nginx allows same-origin embedding in PrairieLearn's workspace frame while keeping OpenIDEA's other restrictive content security policy directives.

The base image does not include language-specific tooling. Use an image such as [`prairielearn/workspace-openidea-java`](../openidea-java/) for Java support.
