---
name: course-files
description: Use when writing or reviewing PrairieLearn server code that reads, serves, edits, copies, or checks out course files.
---

Preserve links between course directories. Keep file access inside the course and outside `.git`. Keep any narrower limits the operation already has. A path can pass `contains()` and still point elsewhere through a symlink.

Use [course-files.ts](../../../apps/prairielearn/src/lib/course-files.ts) for both Git and local courses.

- **Read or serve** with `readCourseFile`, `readCourseJson`, or `openCourseFile`. Read from the open handle because a checkout can change the path. For downloads, use [sendCourseDownload or sendCourseFile](../../../apps/prairielearn/src/lib/express/send-file.ts).
- **Edit** under the course lock. Use `resolveCoursePath` to follow a link and stage the resolved path in Git. Never retry a failed write with the unresolved path. Check only the affected paths during ordinary edits.
- **Rename, delete, or create** with `resolveCourseEntry`. It resolves only the parent. Use `mkdir` or the `wx` file flag for exclusive creation. A normal `writeFile` follows the final link.
- **Copy** with `copyContainedCoursePath`. Check the destination separately. Use `newDirectory: true` to create a fresh directory and remove it if the copy fails. Nested links are preserved by default. Use `dereference: true` for independent copies and discard partial results on failure. Give copied metadata its own file as in [writeCopiedMetadataFile](../../../apps/prairielearn/src/lib/editors.ts).
- **Check out** with [checkoutCourseRevision](../../../apps/prairielearn/src/lib/course-git.ts) under the course lock, including retries and rollbacks. Clone with `--no-checkout` first. The editor uses Git to restore the checkout after a failed save. For edits with Git disabled and transfers staged outside the checkout, clean up partial copies explicitly.
