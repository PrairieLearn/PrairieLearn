# PrairieLearn

Official PrairieLearn plugin for Claude Code. Connects Claude to PrairieLearn over MCP with OAuth sign-in and bundles PrairieLearn's course-authoring and analysis skills.

## What's included

- **MCP server (`prairielearn`):** Connects to `https://us.prairielearn.com/pl/mcp` using OAuth 2.1 (PKCE + Client ID Metadata Documents). Exposes tools to list courses, read course datasets, diagnose assessment issues, migrate legacy `allowAccess` rules, sync course repositories, and perform role-authorized course actions (issues, student labels, publishing extensions, and assessment time limits).
- **Skills:**
  - `prairielearn-questions` — Write, edit, review, and debug PrairieLearn questions.
  - `prairielearn-course-data` — Analyze student results, submissions, enrollments, extensions, and reported issues.
  - `diagnose-assessment-issues` — Diagnose problems in an assessment from past student results and question source.
  - `copy-course-instance-to-new-term` — Copy a course instance to a new term and map dates to the new academic calendar.
  - `share-course-content` — Configure question, assessment, and course instance sharing.

## Authentication

When you first invoke a PrairieLearn tool, Claude Code opens your browser to approve the connection in PrairieLearn. Access is scoped to the permissions you approve and restricted to your existing course roles. Connections can be revoked at any time from your PrairieLearn User Settings page.

## Documentation and support

- Documentation: <https://docs.prairielearn.com>
- Privacy Policy: <https://www.prairielearn.com/legal/privacy>
- Terms of Service: <https://www.prairielearn.com/legal/terms>
- Support: <support@prairielearn.com>
