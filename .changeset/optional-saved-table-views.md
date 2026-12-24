---
'@prairielearn/ui': minor
---

Add optional personal layouts to `TanstackTableCard`. Use `useTableViewPreferences` to save column visibility, widths and frozen columns with application-provided persistence callbacks. Use `useTableViewQueryState` for the same controls with bookmarkable visibility and frozen columns.

Keep application-pinned utility columns frozen when changing layouts and recalculate virtualized column widths after a reset.
