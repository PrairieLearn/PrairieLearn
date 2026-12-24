# `@prairielearn/ui`

UI components, utilities, and styles shared between PrairieLearn and PrairieTest.

## TanStack tables

`TanstackTable` and `TanstackTableCard` render table instances created by TanStack Table v9. This package configures the TanStack features used by these components, so create columns with `createTanstackTableColumnHelper` and tables with `useTanstackTable` instead of using the upstream constructors directly.

### Creating a table

Define columns with a helper specialized for your row type, create the table inside your component, and pass the resulting instance to `TanstackTableCard`:

```tsx
import {
  TanstackTableCard,
  createTanstackTableColumnHelper,
  useTanstackTable,
} from '@prairielearn/ui';

type StudentRow = {
  uid: string;
  name: string;
  status: 'joined' | 'invited' | 'removed';
};

const columnHelper = createTanstackTableColumnHelper<StudentRow>();
const columns = columnHelper.columns([
  columnHelper.accessor('uid', { header: 'UID' }),
  columnHelper.accessor('name', { header: 'Name' }),
  columnHelper.accessor('status', { header: 'Status' }),
]);

export function StudentsTable({ students }: { students: StudentRow[] }) {
  const table = useTanstackTable({
    columns,
    data: students,
  });

  return (
    <TanstackTableCard
      table={table}
      title="Students"
      singularLabel="student"
      pluralLabel="students"
      globalFilter={{ placeholder: 'Search students...' }}
      tableOptions={{}}
      style={{ height: 500 }}
    />
  );
}
```

`columnHelper.columns()` preserves the individual value types when an array contains columns for different fields. Keep the resulting array referentially stable: define static columns outside the component as shown above, or memoize columns that depend on props or state.

`TanstackTable` virtualizes its rows and columns by default, so its container needs a bounded height. The example uses an explicit height; in a fill-height layout, use `className="h-100"` inside an already sized parent.

For smaller tables, pass `virtualized: false` in `tableOptions` and omit the explicit height to render every row and column in normal document flow. The table grows with its content, including empty states, and the page handles vertical scrolling. Wide tables still scroll horizontally, with pinned columns remaining visible. Headers scroll with the page in this mode.

For example, replace the card in `StudentsTable` above with:

```tsx
<TanstackTableCard
  table={table}
  title="Students"
  singularLabel="student"
  pluralLabel="students"
  globalFilter={{ placeholder: 'Search students...' }}
  tableOptions={{ virtualized: false }}
/>
```

`TanstackTableCard` handles Cmd/Ctrl+F consistently in both modes: the first press focuses table search; pressing it again while that input is focused opens native browser find. With virtualization disabled, browser find can search all rows and columns remaining after table filtering and column visibility settings, including content outside the viewport. With virtualization enabled, browser find is limited to the content currently rendered in the DOM.

The search field takes its initial text from the table. Typing updates the field immediately and applies the filter after 150 ms by default. Set `globalFilter.debounceMs` to `0` to apply each keystroke immediately.

For a page action such as restoring a saved search, create a ref with `useRef<TanstackTableSearchHandle>(null)` and pass it as `globalFilter.searchRef`. Calling `searchRef.current?.setSearch(savedText)` updates the field and the removable search filter, cancels pending typing, and applies the saved text to the table immediately. Pass an empty string to clear it.

Include the table styles once in the stylesheet for the page or application:

```css
@import url('@prairielearn/ui/components/styles.css');
```

Use `TanstackTable` instead of `TanstackTableCard` when you only need the table itself, without the card header, global search, column manager, or row-count status. See [`instructorStudents.html.tsx`](../../apps/prairielearn/src/pages/instructorStudents/instructorStudents.html.tsx) for a full example with controlled state, selection, custom cells, URL persistence, filters, and CSV download.

### Saving a default column layout

To let a user save one default layout, pass the result of `useTableViewPreferences` to both the table and the card. Omitting `viewPreferences` keeps the original toolbar and reset behavior.

```tsx
import {
  TanstackTableCard,
  type TableViewPreferences,
  useTableViewPreferences,
  useTanstackTable,
} from '@prairielearn/ui';

function StudentsWithViews({
  students,
  savedView,
  persist,
}: {
  students: StudentRow[];
  savedView: TableViewPreferences | null;
  persist: (view: TableViewPreferences | null) => Promise<void>;
}) {
  const view = useTableViewPreferences({
    columns,
    defaultView: { columnVisibility: { status: false } },
    savedView,
    onSave: persist,
    onDelete: () => persist(null),
    description: 'Save your column visibility, widths, and frozen columns for the students table.',
  });
  const table = useTanstackTable({ data: students, ...view.tableOptions });

  return (
    <TanstackTableCard
      table={table}
      viewPreferences={view.cardOptions}
      title="Students"
      singularLabel="student"
      pluralLabel="students"
      globalFilter={{ placeholder: 'Search students' }}
      tableOptions={{ virtualized: false }}
    />
  );
}
```

The application owns persistence and chooses the user and table that a view belongs to. Supply `savedView` at mount, including during server rendering. Update it after a successful save or deletion. Reject the callback promise on failure so the dialog stays open for retry. The card blocks repeat submissions while it waits. You can also pass `isPending`, `updateDescription`, and `removeDescription` to the hook.

When the column layout differs from the saved view or, if none exists, the application default, a blue dot appears on **View**. Open the menu to choose **Save as default** or **Discard changes**. Saving captures visibility and width changes relative to `defaultView`, plus the frozen columns at the start of the table. Automatic measurements, search, filters, sorting and selection stay out of the saved layout.

**Discard changes** reapplies the saved view or the application default without writing to storage. **Restore original layout** is available in the same menu whenever a saved view exists. After confirmation, it deletes the saved view and restores the application layout.

Use stable column IDs. Pass `defaultColumn`, `enableHiding`, `enableColumnPinning` and `enableColumnResizing` to the hook when customizing these options. The hook forwards these options to the table and ignores obsolete or unsupported settings. Configure sorting on the table itself. The save and update dialogs always explain which settings are saved.

Declare a utility column such as a selection checkbox with `enableHiding: false` and `meta.excludeFromViewPreferences: true`. Include its ID in `defaultView.columnPinning.start` if the application always freezes it. Otherwise, it stays frozen only while a later column is frozen. A wrapper that adds columns after the hook runs retains control of those columns. Discard and restore preserve their pins, visibility and widths.

#### Combining a saved view with URL state

Inside a `NuqsAdapter`, use `useTableViewQueryState` in place of `useTableViewPreferences`. It accepts the same options and returns the visibility and pinning state and change handlers in `tableOptions`. The application still owns persistence. Tables using `useTableViewPreferences` alone need no URL adapter.

```tsx
const view = useTableViewQueryState({
  columns,
  defaultView: { columnVisibility: { status: false } },
  savedView,
  onSave: persist,
  onDelete: () => persist(null),
});
const table = useTanstackTable({ data: students, ...view.tableOptions });
```

Pass `view.cardOptions` to the card as above. If you control other fields such as sorting, spread `view.tableOptions.state` into the table's `state` alongside them. To customize the parameter names, pass a second argument such as `{ columns: 'studentColumns', frozen: 'studentFrozen' }`.

- Each missing parameter inherits the saved layout or, if none exists, the application defaults. This also applies on the server.
- `?columns=uid,name` shows only those optional columns. `?columns=` hides all optional columns. Neither changes widths or frozen columns.
- `?frozen=name` freezes columns through **Name** in the current column order. The menu, saved views and bookmarks use the same rule and ignore unavailable columns. `?frozen=` clears personal pins and keeps application pins.
- **Discard changes** clears both layout parameters. **Restore original layout** clears them only after deletion succeeds. Both actions preserve other parameters, including filters and sorting.

### Adding a multi-select column filter

Column filters have two parts: a `filterFn` on the column defines which rows match, and `tableOptions.filters` tells the table which control to render in that column's header. To make the basic table's `status` column filterable, replace its column definition with:

```tsx
import {
  MultiSelectColumnFilter,
  type MultiSelectFilterValue,
  applyMultiSelectFilter,
} from '@prairielearn/ui';

const STATUS_VALUES = ['joined', 'invited', 'removed'] as const;

columnHelper.accessor('status', {
  header: 'Status',
  filterFn: (row, _columnId, filter: MultiSelectFilterValue<StudentRow['status']>) => {
    return applyMultiSelectFilter(filter, (values) => values.includes(row.original.status));
  },
});
```

Then update the `TanstackTableCard` inside `StudentsTable` to render the matching header control:

```tsx
<TanstackTableCard
  table={table}
  title="Students"
  singularLabel="student"
  pluralLabel="students"
  globalFilter={{ placeholder: 'Search students...' }}
  tableOptions={{
    filters: {
      status: ({ header }) => (
        <MultiSelectColumnFilter column={header.column} allColumnValues={STATUS_VALUES} />
      ),
    },
  }}
  style={{ height: 500 }}
/>
```

The filter supports both include and exclude modes. For larger value sets, pass `showSearch` to add fuzzy search with a placeholder derived from the column label. Use `searchPlaceholder` to override that placeholder, or `getSearchText` when the stored value differs from the text rendered to the user.

## URL state with `nuqs`

This package provides an adapter for using [`nuqs`](https://nuqs.47ng.com/) during server rendering and parsers for common TanStack Table state.

### Adapter

Wrap any component that uses `nuqs` hooks in `NuqsAdapter`. On the server, pass the current URL's search string; after hydration, the adapter reads from `location.search` automatically.

```tsx
import { NuqsAdapter } from '@prairielearn/ui';

<NuqsAdapter search={search}>
  <StudentsTable students={students} />
</NuqsAdapter>;
```

### Table state parsers

Import the parsers and `useQueryState` at module scope:

```tsx
import { useQueryState } from 'nuqs';

import { parseAsColumnPinningState, parseAsSortingState } from '@prairielearn/ui';
```

Then, inside `StudentsTable`, replace the original `useTanstackTable` call with URL-backed state and the corresponding change callbacks:

```tsx
const [sorting, setSorting] = useQueryState('sort', parseAsSortingState.withDefault([]));
const [columnPinning, setColumnPinning] = useQueryState(
  'pin',
  parseAsColumnPinningState.withDefault({ start: [], end: [] }),
);

const table = useTanstackTable({
  columns,
  data: students,
  state: { sorting, columnPinning },
  onSortingChange: setSorting,
  onColumnPinningChange: setColumnPinning,
});
```

The available parsers are:

- `parseAsSortingState`: sorting state, encoded as `column:asc` or `column:desc`.
- `parseAsColumnVisibilityStateWithColumns(allColumns, defaultValueRef?)`: visible column IDs, encoded as a comma-separated list.
- `parseAsColumnPinningState`: start-pinned column IDs, encoded as a comma-separated list. End pinning is not persisted by this parser.
- `parseAsNumericFilter`: a numeric comparison or empty-value filter, encoded as values such as `gte_5`, `lt_7`, or `empty`.
- `parseAsMultiSelectFilter(allowedValues?)`: include or exclude values for `MultiSelectColumnFilter`.

## Other components

### ComboBox and TagPicker

`ComboBox` and `TagPicker` are accessible single- and multi-selection inputs built on [React Aria](https://react-spectrum.adobe.com/react-aria/).

```tsx
import { useState } from 'react';

import { ComboBox, TagPicker, type ComboBoxItem } from '@prairielearn/ui';

const items: ComboBoxItem[] = [
  { id: '1', label: 'Apple' },
  { id: '2', label: 'Banana' },
];

function FruitInputs() {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  return (
    <>
      <ComboBox items={items} value={selectedId} onChange={setSelectedId} label="Favorite fruit" />
      <TagPicker
        items={items}
        value={selectedIds}
        onChange={setSelectedIds}
        label="Available fruits"
      />
    </>
  );
}
```

Items can include `searchableText` for filtering on text different from the label, and `data` for custom data passed to `renderItem`.

### FilterDropdown

`FilterDropdown` is an accessible multi-select dropdown for a set of filter values.

```tsx
import { useState } from 'react';

import { FilterDropdown, type FilterItem } from '@prairielearn/ui';

const items: FilterItem[] = [
  { id: '1', name: 'JavaScript', color: 'blue1' },
  { id: '2', name: 'TypeScript', color: 'blue2' },
  { id: '3', name: 'Python', color: 'green1' },
];

function LanguageFilter() {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  return (
    <FilterDropdown
      label="Language"
      items={items}
      selectedIds={selectedIds}
      onChange={setSelectedIds}
    />
  );
}
```

The `color` property maps to PrairieLearn's badge color classes, such as `color-blue1`. Use `renderItem` for custom rendering.
