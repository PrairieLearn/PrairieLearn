# workspace-openidea-java

This image is based on [`prairielearn/workspace-openidea-base`](../openidea-base/) with support for Java development.

The image includes OpenJDK 25 and the native `java-analyzer` language server, which OpenIDEA uses for Java code insight, run, and debug support. OpenIDEA's Java integration is built in, so no additional Java IDE plugin needs to be downloaded. These are available at startup without network access. Maven and Gradle have limited support for now.

## Running a main class

For questions involving multiple Java classes, OpenIDEA will run the main class of the currently open file by default. To run a particular main class regardless of the open file, add a project run configuration in `.openidea/run.toml` inside the workspace files for your question. Replace `example.app.Main` with the fully qualified name of your main class:

```toml
[[configurations]]
id = "user:run-main"
name = "Run Main"
kind = "application"
command = "java"
args = ["-cp", "${classpath}", "example.app.Main"]
```

Select **Run Main** in the run configuration menu if it is not already selected.

For a plain Java project without Maven or Gradle, mark the source directory in a `.classpath` file at the workspace root. For example, if the Java sources are under `src`, use:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<classpath>
  <classpathentry kind="src" path="src"/>
</classpath>
```
