---
'@prairielearn/ui': minor
---

Allow TanstackTableCard to display individually removable filters and customize the card heading and toolbar.

Page actions can use `globalFilter.searchRef` to restore or clear the search. Typing updates the search field immediately, and `globalFilter.debounceMs` configures when the table applies the filter.
