# workspace-jupyterlab-base

This image serves as a base for building other images that use JupyterLab. It includes shared configuration to make JupyterLab work well as a PrairieLearn workspace image.

## Configuration

To automatically open a file when the workspace is started, set the `LAUNCH_FILE_NAME` environment variable in your question's `info.json`:

```json
{
  "workspaceOptions": {
    "image": "prairielearn/workspace-jupyterlab-base",
    "environment": {
      "LAUNCH_FILE_NAME": "some_file.ext"
    }
  }
}
```

Replace `some_file.ext` with your file. It is expected that this file exists inside of the `workspace/` directory of the question. See the [workspaces documentation](https://docs.prairielearn.com/workspaces/) for more details on environment variable usage.

### Real-time collaboration

Real-time collaboration is enabled by default. Everyone who has the same workspace open, such as the members of a group, sees each other's edits as they are made, and changes are saved automatically. To disable it, set the `ENABLE_REAL_TIME_COLLABORATION` environment variable to `"false"` in your question's `info.json`:

```json
{
  "workspaceOptions": {
    "image": "prairielearn/workspace-jupyterlab-base",
    "environment": {
      "ENABLE_REAL_TIME_COLLABORATION": "false"
    }
  }
}
```
