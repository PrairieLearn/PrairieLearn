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
- Only authoring sessions receive an editable checkout. Viewer snapshots omit symlinks and Git metadata and are protected by filesystem permissions. Other sessions without source access get an empty course directory. Everyone can work in scratch and use `share_file` to download reports.
- Scout uses the same role-independent instructions for everyone. Each turn and steering message supplies the current course role and each authorized instance's student data role as application context. An omitted instance grants no student data access.
- The catalog of course actions stays stable. Typed role requirements drive the descriptions Scout and MCP receive. PrairieLearn checks the target before Scout offers a review and again when the action runs. File review requests from read-only sessions are refused. Dataset discovery and reads use current permissions.

## What changes during a chat?

| Change                                                                                           | Result                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gain or lose access to an instance                                                               | The same chat continues if the user still has Scout access and the same workspace. New reads use current grants. Earlier downloads, messages and reports can remain available. |
| Student Data Editor becomes Student Data Viewer                                                  | Analysis continues. A previously proposed change will fail if approved after the downgrade.                                                                                    |
| Course Owner becomes Editor                                                                      | The checkout stays editable. The next turn sees the new role.                                                                                                                  |
| Course source changes between editable, read-only and unavailable, or administrator mode changes | The previous chat is hidden until the original workspace is available again. Start a new chat with the current permissions.                                                    |
| Lose all staff access                                                                            | New requests are denied and the active turn stops when the Worker receives a denial.                                                                                           |

The conversation's `access_scope` stores only source access and administrator mode. Conversations remain private to the signed-in creator. Once Scout has student data access during a turn, web search stays off for that chat, even after the grant is removed. Start a new chat without student data access to use web search.

The Worker receives current permissions with the existing usage decision. It records incurred usage even on denial. An allowed decision can be reused for up to 60 seconds within a turn. Usage reporting is driven by incurred usage, so a long-running operation can finish before revocation is detected. Each PrairieLearn data read and write still checks live authorization independently.

## Rollout

Apply the nullable `access_scope` migration, deploy the updated Worker and sandbox image, then enable the updated PrairieLearn application. Drain active sessions before switching. The application requires a workspace-aware creation response. **Pre-release chats without a saved permission scope are hidden.** No rows are deleted. Current roles cannot establish what a previous checkpoint contains.

## Verification

From the repository root, run the suites separately because they use shared database fixtures.

```sh
pnpm test apps/prairielearn/src/tests/{courseAgent,courseAgentTools,courseAgentFile,database}.test.ts apps/prairielearn/src/ee/lib/course-agent apps/prairielearn/src/ee/components/courseAgent apps/course-agent/src apps/prairielearn/src/tests/mcpServer.test.ts
pnpm --filter @prairielearn/prairielearn test:e2e courseAgent.spec.ts --workers=1
```

The browser tests use test accounts and check the panel without sending prompts to a model. The integration tests use a stand-in for the conversation service. For a live smoke test, follow the [local setup](README.md#local-usage) with synthetic records and use the examples above. Check the CSV contents against the selected term, deny a proposed change, and verify the original record. Downgrade Student Data Editor to Viewer and verify the chat still opens while new writes fail. Then change course Editor to Viewer and verify the old editable chat and its download are inaccessible.
