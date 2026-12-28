# PrairieLearn

PrairieLearn is an educational learning platform with a focus on automated assessments. This is a monorepo that contains both applications (in `apps/*`) and libraries (in `packages/*`).

## Tech stack

- Frontend: TypeScript / React / Bootstrap / TanStack
- Backend: TypeScript / Express / Python / PostgreSQL

## Applications

- `apps/prairielearn`: The main PrairieLearn web application. Key files:
  - `apps/prairielearn/src/server.ts`: Entry point for the PrairieLearn web application. Initializes the Express server and maps URLs to pages.
  - `apps/prairielearn/src/pages/`: Individual pages of the PrairieLearn application. You would add a new page here.

- `apps/grader-host`: The application that runs external grading jobs.
- `apps/workspace-host`: The application that runs workspace containers.

## Packages

Libraries live in `packages/`. If you update a public package (one without `"private": true` in its `package.json`), you MUST add a changeset. Create a markdown file in `.changeset/` with a name like `fix-my-bug.md` containing:

```markdown
---
'@prairielearn/package-name': patch
---

Description of the change
```

Use `patch` for bug fixes, `minor` for new features, and `major` for breaking changes.

Frequently used packages:

- `@prairielearn/ui`: UI components for the PrairieLearn web application.

## Dependency management

Whenever `pnpm-lock.yaml` needs to be updated, run `pnpm dedupe` from the repository root after updating dependencies and include any resulting lockfile changes. CI checks the lockfile with `pnpm dedupe --check`.

## Git

- NEVER amend commits or force push unless specifically requested.
- NEVER rebase unless specifically requested, always use merge commits.
- ALWAYS create pull requests as drafts unless specifically requested.
- When creating pull requests, follow the PR template in `.github/PULL_REQUEST_TEMPLATE.md`.
- In PR descriptions, keep the Testing section high signal. Do not list routine lint/typecheck/test commands just because they were run locally, and do not mention that CI will run. Mention only manual verification, docs rendering, screenshots, special test coverage, or unusual validation that helps reviewers understand the change.

## Building, type checking, and linting

Before finishing, typecheck, lint, and format the changed files using the targeted commands below.

`make format-changed` autofixes and formats all branch changes, including untracked files. Use it only when that entire scope belongs to the task.

### TypeScript

Typechecking:

- Individual files: `./scripts/typecheck-file.sh path/to/file.ts [path/to/file2.ts] ...`
- All files: `make build`. You will need to do this after making changes to a package.

Linting:

- Individual files: `pnpm oxlint --fix path/to/file.ts`. oxlint runs nearly all JS/TS rules; shared rules are in `packages/oxlint-config` and PrairieLearn-specific overrides are in `oxlint.config.mts`. ESLint only runs `@prairielearn/safe-db-types` on `.tsx` files in `apps/prairielearn` and lints HTML/mustache files; for those, also run `pnpm eslint --fix path/to/file.tsx`.
- All files: `make lint-js`
- Suppress oxlint rules with `oxlint-disable` comments and ESLint rules with `eslint-disable` comments. Each tool ignores the other's directives, so use the prefix of the tool that reports the error.
- Check for dead code with `make lint-dependencies`.

Formatting:

- Individual files: `pnpm oxfmt path/to/file.ts`
- All files: `make fix-js`

### Python

Typechecking:

- Individual files: `pnpm pyright path/to/file.py`. Prefer using a skill / LSP / MCP for this to improve performance.
- All files: `make typecheck-python`

Linting:

- Individual files: `uv run ruff check --fix path/to/file.py`
- All files: `make lint-python`

Formatting:

- Individual files: `uv run ruff format path/to/file.py`
- All files: `make fix-python`

### Other tools / languages (e.g. SQL, Markdown, Shell)

Markdown, JSON, YAML, TOML, CSS, and HTML files should also be formatted with `pnpm oxfmt path/to/file.{md,json,yml,toml,css,html}`. SQL and shell files should be formatted with `pnpm prettier --write path/to/file.{sql,sh}`, since oxfmt doesn't support them. Reference the Makefile for commands to format/lint/typecheck other tools / languages.

## Database and schema changes

All applications share a single Postgres database. See `database/` for descriptions of the database tables and enums. All tables have corresponding Zod types in `apps/prairielearn/src/lib/db-types.ts`.

Migrations are stored in `apps/prairielearn/src/migrations`. When working with migrations, ALWAYS refer to the migration [`README.md`](apps/prairielearn/src/migrations/README.md) for details on how to create, run, and sequence migrations. Migrations are often a multi-step process that should be broken into multiple PRs.

If a migration was created on the current feature branch (i.e., it has not been merged to master), modify it directly instead of creating a new migration.

If you make a change to the database, make sure to update the database schema description in `database/` and the Zod types/table list in `apps/prairielearn/src/lib/db-types.ts`.

After any migration or `database/` schema-description change, run `apps/prairielearn/src/tests/database.test.ts` after the final edit. Re-run it after renaming a constraint or index: entry ordering in `database/tables/*.pg` is significant and must match the generated database description.

Dropping a sproc (stored procedure) only requires removing the file from `apps/prairielearn/src/sprocs` and updating `apps/prairielearn/src/sprocs/index.ts`. Do not author a migration that uses `DROP FUNCTION`.

When inserting audit events (`insertAuditEvent`), always do so inside the same transaction as the action being audited. Use `runInTransactionAsync` to wrap the original database mutation and its corresponding audit log insertion together. This ensures that if either the action or the audit event fails, both are rolled back.

Use `queryOptional...()` functions from `@prairielearn/postgres` when a row may not exist. The equivalent for model or library functions is to name them `selectOptional...()`.

Course content repositories use JSON files like `infoCourse.json`, `infoCourseInstance.json`, and `infoAssessment.json` to configure different parts of the course. The schemas for these files are stored as Zod schemas in `schemas/`. If you make a change to a schema file in `schemas/`, make sure to update the JSON schema with `make update-jsonschema`.

When implementing or reviewing server code that reads, serves, edits, copies, or checks out course files, see the [`course-files` skill](./.agents/skills/course-files/SKILL.md) for symlink handling and path validation.

When working with assessment "groups" / "teams", see the [`groups-and-teams` skill](./.agents/skills/groups-and-teams/SKILL.md).

### Course sync version

Bump `SYNC_VERSION` in `apps/prairielearn/src/sync/syncFingerprint.ts` whenever unchanged course files could produce different stored metadata or sync diagnostics after a deploy. Examples include changing schema defaults, adding or changing a synced column, and adding validation. Pure refactors and changes limited to sync timing or log wording do not require a bump.

### Models and libraries

`apps/prairielearn/src/models/` and `apps/prairielearn/src/lib/` are organizational conventions for reusable application code, not strict dependency layers. Choose a location based on the helper's primary responsibility:

- Model modules in `apps/prairielearn/src/models/` should map one-to-one to a primary database table and contain operations centered on that table's entity. Do not create a model without a corresponding primary table. A model may join or update related tables and contain entity-specific business rules, but those operations must remain centered on its primary table.
- Put cross-entity workflows, orchestration, authorization or context helpers, analytics, and other reusable logic without a corresponding primary database table in `apps/prairielearn/src/lib/`. Library modules may execute SQL or call model functions.
- Before adding a helper or query, extend an existing model or library module that already owns the responsibility when one exists.

### SQL query conventions

- Node is authoritative for operations that depend on rule-bearing IANA timezone data, such as parsing civil times, calculating DST-aware boundaries, and grouping or formatting in course or institution timezones. Fixed-UTC timestamp arithmetic, truncation, bucketing, and internal transport serialization may remain in PostgreSQL because UTC has no mutable timezone rules; do not move these operations to Node solely for timezone ownership, especially when doing so adds query round trips. Never rely on the PostgreSQL session timezone for UTC behavior; make UTC explicit.
- Always prefer existing model functions or library helpers over one-off raw SQL queries. Check `apps/prairielearn/src/models/` and `apps/prairielearn/src/lib/` before writing any database queries. Only write raw queries when no suitable abstraction exists.
- Prefer selecting whole rows and using canonical `db-types` entities. When selecting all columns from a table as JSON, use `to_jsonb(table.*)` rather than explicit `jsonb_build_object` calls or returning columns explicitly in a SELECT statement because it automatically includes all columns and stays in sync with schema changes and Zod types.
  - When a query spans multiple tables, model it as a composite object with named canonical `db-types` entities plus any true computed fields, rather than flattening columns or embedding one entity inside another.
  - Use narrower SQL projections and matching types when the caller does not need large payload columns, especially for queries returning many rows. Omit these columns in SQL; discarding fields in Node does not avoid the transfer or memory cost.
  - Large-payload watchlist: `ai_grading_jobs.prompt` (can contain base64 submission images) and `completion`; `submissions.submitted_answer`, `raw_submitted_answer`, `true_answer`, `params`, and `feedback`; `variants.params`, `true_answer`, and `options`.
- When writing SQL, get table and column names from `database/tables/` (the source of truth) or from nearby existing queries in the same feature area. Do NOT rely on names found in old migrations, as tables and columns may have been renamed since those migrations were written.
- Many tables (e.g. `courses`, `course_instances`, `assessments`; see `deleted_at` in `database/tables/`) are soft-deleted: deleting only sets a `deleted_at` timestamp, and child rows are generally NOT cascade-deleted. When selecting from or joining these tables, filter with `deleted_at IS NULL` unless the row was already validated as live upstream (e.g. loaded by a middleware like `authzCourseOrInstance` and passed down by primary key) or deleted rows are intentionally needed (e.g. rendering historical submissions, sync code).
- Never inline SQL strings in TypeScript code. Place SQL queries in a `.sql` file alongside the TypeScript file using `-- BLOCK query_name` delimiters, load them with `sqldb.loadSqlEquiv(import.meta.url)`, and reference them as `sql.query_name`.

## TypeScript guidance

### Library usage conventions

- Use `tRPC + @trpc/tanstack-react-query` for new client/server communication. When interacting with existing REST APIs, use `@tanstack/react-query`. See the [`trpc` skill](./.agents/skills/trpc/SKILL.md) for conventions on authorization scopes, file structure, and client-side patterns.
- Use `react-hook-form` for form handling.
- Use the [`express-request-validation` skill](./.agents/skills/express-request-validation/SKILL.md) when validating Express request parameters, query strings, or bodies with Zod.
- Prefer `extractPageContext(res.locals, ...)` over accessing `res.locals` properties directly in route handlers. This provides better type safety and ensures consistent access patterns.
- Use `nuqs` for URL query state in hydrated components. Use `NuqsAdapter` from `@prairielearn/ui` and pass the search string from the router. See `pages/home/` for an example.

### Common mistakes & gotchas

- Information about the current user, course instance, course, etc. is stored in `res.locals` in route handlers. Types for `res.locals` are defined in `apps/prairielearn/src/lib/res-locals.ts`.
- NEVER use `as any` casts in TypeScript code to avoid type errors.
- Don't add extra defensive checks or try/catch blocks that are abnormal for that area of the codebase (especially if called by trusted / validated codepaths).
- Don't add extra comments that a human wouldn't add or that are inconsistent with the rest of the file. Comments should explain _why_, not _what_. If a comment just restates the code, remove it.
- Express request handlers must always either send a response (either by calling `res.send`/etc. or throwing an error) or explicitly pass control by calling `next(...)`.
- DO NOT re-export functions or types from other modules for convenience or backward compatibility within applications (e.g. `export { bar } from 'foo'` in `apps/*`). When moving a function to a new module, update all callers to import from the new location directly. Package-level barrel exports in `packages/*/src/index.ts` are expected and should be used to provide a clean public API.
- When importing library code, prefer top-level imports instead of using dynamic `import()` statements inside functions. Notable exceptions are our `ee` code, and module registration patterns.
- When formatting dates and intervals, use the functions from `@prairielearn/formatter` to ensure consistent formatting across the application. The timezone should be retrieved from the course instance, the course, or the institution, in this order of preference, using the values from `res.locals` where available.

### User interface conventions

- Look for existing shared UI components in `apps/prairielearn/src/components/` or `@prairielearn/ui` before building new ones. When the same UI pattern appears across multiple pages, extract it into a shared component rather than duplicating code.
- For basic UI elements that have a dedicated Bootstrap component, use `react-bootstrap` components. For more complex / interactive UI elements, use `react-aria`.
- Titles and buttons should use sentence case ("Save course", "Discard these changes").
- Form inputs with validation errors should include `aria-invalid` and `aria-errormessage` attributes pointing to the error message element's `id`.
- Prefer using [Bootstrap Icons](https://icons.getbootstrap.com/) for icons in new code.

### Testing

Integration and unit tests are written with Vitest. End-to-end tests are written with Playwright. Unit tests are located next to the code they test in files with a `.test.ts` suffix. Integration tests are located in dedicated `tests` directories, e.g. `apps/prairielearn/src/tests`. End-to-end tests are located in `apps/prairielearn/src/tests/e2e`.

Individual tests:

- For integration and unit tests, use `pnpm test path/to/file.test.ts` from the root directory.
- For end-to-end tests, use `pnpm --filter @prairielearn/prairielearn test:e2e path/to/integration.spec.ts` from the root directory.

Avoid running the entire test suite unless necessary, as it can be time-consuming. However, if you must:

- To run all TypeScript tests, use `pnpm test` from the root directory

Tests expect Postgres, Redis, and an S3-compatible store to be running, and usually they already are. If you suspect that they're not, run `make start-support` from the root directory.

Verify UI changes in a browser against the development server, capturing screenshots when useful. The dev server uses `CONDUCTOR_PORT` if set, otherwise port `3000`.

When writing tests:

- Add tests that protect against realistic regressions in behavior owned by the changed layer. Focus on interactions between components, known regression risks, and complex behavior that is difficult to verify by inspection.
- Keep test setup and mocking proportionate to the behavior under test. Avoid reproducing straightforward implementation logic, duplicating coverage of shared behavior, or exhaustively testing implausible cases.
- Choose the smallest effective test scope, weighing regression protection against review, maintenance, and runtime cost.
- Don't add assertion messages unless they provide information that isn't obvious from reading the assertion itself (e.g., `assert.isNull(linkRecord)` is clear without a message).
- Don't use defensive checks in tests. Tests should fail fast if unexpected data exists.
- Don't add comments that narrate what the code already says (e.g., `// Click the button` before a `.click()` call). Only add comments when the intent isn't obvious from reading the code.
- Prefer using the existing test course and its course instances for testing. Don't create new courses or course instances just to get a clean slate; instead, use transaction rollbacks or wipe the state between tests.
- To enable a feature flag for a test you can use `withConfig({ features: { 'feature-name': true } }, async () => { ... })`.
- For Playwright end-to-end test authoring conventions, follow the [`playwright-testing` skill](./.agents/skills/playwright-testing/SKILL.md).

### Rendering HTML

The PrairieLearn web application renders HTML in one of two ways:

- Static HTML is rendered with an `html` tagged-template literal from the `@prairielearn/html` package. See [`packages/html/README.md`](packages/html/README.md) for details.
- Interactive components are built and rendered with React and hydrated with utilities from the `@prairielearn/react` package. See [`packages/react/README.md`](packages/react/README.md) for details.

Inline `PageLayout` directly in the Express route handler rather than creating wrapper components. See `pages/publicQuestions/publicQuestions.tsx` for an example.

### React guidance

- A file at `./foo.tsx` should be imported as `./foo.js` from other files.
- Use `clsx` in React components.
- Define component props directly in the function signature (e.g., `function Foo({ a, b }: { a: string; b: number })`) instead of declaring a separate named interface. Exception: if the props type is used by multiple components or exported, a named interface is fine.
- Pass `res.locals` to `getPageContext` to get information about the course instance / authentication state.
- If you hydrate a component with `Hydrate`, you must register the component with `registerHydratedComponent` in a file in `apps/prairielearn/assets/scripts/esm-bundles/hydrated-components`.
- Don't use `useMemo` for cheap computations. Use `run` from `@prairielearn/run` instead (an IIFE helper that executes a function immediately).
- Don't use `useEffect` to sync internal state to a parent via a callback on every change — instead, let the child own its state and notify the parent imperatively when a user action requires it (e.g., clicking "Save").
- Avoid unnecessary `useEffect` when using `react-hook-form`. The `watch()` function returns reactive values that trigger re-renders automatically, so derived state can be computed directly without `useEffect`.
- When a `useEffect` is necessary, add a comment explaining what it does — the intent of effects is often non-obvious.
- In hydrated components using `react-hook-form`, always add `defaultValue` (text inputs, textareas, selects) or `defaultChecked` (checkboxes) alongside `{...register(...)}`. Without these, values aren't populated until client hydration, causing a flash of empty fields.

## Python guidance

Elements (similar to React components, used to build interactive questions) are written in Python and are located in `apps/prairielearn/elements/`.

When changing element properties or options, you MUST update the corresponding documentation in `docs/elements/<element-name>.md` to match.

When modifying or reviewing element controllers — especially adding fields to `data["params"]` or `data["correct_answers"]` — see the [`element-backwards-compat` skill](./.agents/skills/element-backwards-compat/SKILL.md) for the rules that protect existing variants from breaking.

When changing or reviewing an element's accepted/generated HTML attribute contract, see the [`element-validation` skill](./.agents/skills/element-validation/SKILL.md) to keep schema modules, legacy AI validation, Python render-time checks, and element docs aligned.

When creating a new element or changing an element's runtime dependencies, scripts, styles, or bundled assets, see the [`element-runtime-assets` skill](./.agents/skills/element-runtime-assets/SKILL.md) for the requirement that those assets be browser-loadable as standalone bundles.

### Testing

- For Python tests, use `uv run pytest path/to/testfile.py` from the root directory.
- To run all Python tests, use `make test-python` from the root directory.

## Meta-management

When you get corrected or discover a codebase convention through trial and error, consider whether adding a rule to this file would prevent the same mistake in future sessions. Only propose an addition if:

- The mistake stems from something non-obvious about this codebase (not general best practices).
- It's likely to recur — another agent reading the current instructions would plausibly make the same error.
- It can be stated as a direct rule ("Use X", "Don't do Y"), not a narrative about what happened.

When proposing, suggest the specific text and which section it belongs in. Don't add it without user approval.
