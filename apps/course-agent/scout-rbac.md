# Scout permissions

Open **Ask Scout** from an instructor page. The panel shows what this conversation can use. Expand **Student data** to see each accessible instance and whether Scout can edit records there. Staff who only have instance permissions start from an instructor page in that instance.

## What each user can do

Course permissions and student data permissions add together. The instance used to open the panel does **not** limit a conversation to that term. Scout can use all authorized instances of the same course. Ask for a specific term when analyzing scores.

| Role                 | What to try                                                       | Boundary                                                                                    |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Student              | Open an assessment as an enrolled student.                        | Scout is hidden.                                                                            |
| Previewer            | Ask which assessments use a particular question.                  | Explore course metadata and links. No source files, Git history or file review.             |
| Viewer               | Ask how a question generates randomized values.                   | Read a snapshot of deployed course files. No Git history, writable checkout or file review. |
| Editor               | Ask Scout to revise a question and review the diff.               | Edit course files and manage issues. Student records require a separate grant.              |
| Owner                | Use the same authoring workflow as Editor.                        | Ownership alone grants no student records.                                                  |
| System administrator | Enable administrator mode and open the course.                    | Scout uses course Owner privileges. Student data still requires separate permission.        |
| Student Data Viewer  | Ask for a score distribution and a downloadable CSV.              | Analyze records only in authorized instances. No student changes.                           |
| Student Data Editor  | Ask to adjust an assessment time limit or update a student label. | Confirm each change. Publishing extensions also require course editing permission.          |

For example, a Viewer with Student Data Editor in spring and Student Data Viewer in fall can analyze both terms, change a spring time limit after confirmation, and read question source. They cannot change fall records or save course edits. **Always approve** applies only to file and issue changes.

## Enforcement

- PrairieLearn derives permissions from the signed-in user's current roles. Scout is unavailable when the effective user or roles differ. The enterprise, feature, service configuration and example-course checks still apply.
- Only authoring sessions receive an editable checkout and the file review tool. Viewer snapshots omit symlinks and Git metadata and are protected by filesystem permissions. Other sessions without source access get an empty course directory. Prompts and starter suggestions reflect the workspace.
- Each session has writable scratch space. Scout can use Python on authorized datasets and share generated files through `share_file`. Downloads use the conversation's access checks. Web search is disabled whenever the workspace has student data access.
- PrairieLearn filters available datasets and actions and checks requests again on the server. Student data actions require the matching permission in the target instance. Approval never substitutes for permission.
- Conversations are private to their creator. A checkpoint can contain downloaded data, prior messages and scripts. Each conversation records its course role, administrator mode and per-instance access. A change in either direction hides the old chat and blocks reuse until the same permissions return. Start a new chat after a role change. The Worker rechecks access during active work, so cancellation can take time. Revocation cannot recall files already downloaded or text already displayed.

## Rollout

Apply the nullable `access_scope` migration, deploy the updated Worker and sandbox image, then enable the updated PrairieLearn application. Drain active sessions before switching. The application requires a workspace-aware creation response. **Pre-release chats without a saved permission scope are hidden.** No rows are deleted. Current roles cannot establish what a previous checkpoint contains.

## Verification

From the repository root, run the suites separately because they use shared database fixtures.

```sh
pnpm test apps/prairielearn/src/tests/{courseAgent,courseAgentTools,courseAgentFile,database}.test.ts apps/prairielearn/src/ee/lib/course-agent apps/prairielearn/src/ee/components/courseAgent apps/course-agent/src
pnpm --filter @prairielearn/prairielearn test:e2e courseAgent.spec.ts --workers=1
```

The browser tests use test accounts and check the panel without sending prompts to a model. The integration tests use a stand-in for the conversation service. For a live smoke test, follow the [local setup](README.md#local-usage) with synthetic records and use the examples above. Check the CSV contents against the selected term, deny a proposed change, and verify the original record. Then downgrade the user, reload and confirm the old chat and download are inaccessible.
