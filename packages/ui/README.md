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

Include the table styles once in the stylesheet for the page or application:

```css
@import url('@prairielearn/ui/components/styles.css');
```

Use `TanstackTable` to render the grid in a custom layout. See [`instructorStudents.html.tsx`](../../apps/prairielearn/src/pages/instructorStudents/instructorStudents.html.tsx) for a full example with controlled state, selection, custom cells, URL persistence, filters, and CSV download.

### Search in a custom table layout

Use `TanstackTableSearch` with an existing search value and setter. The field displays the supplied value, so URL changes and external clear buttons stay in sync with it.

```tsx
<TanstackTableSearch label="Search students" value={search} onValueChange={setSearch} />
```

Pass `enableFindShortcut` to make it the primary search for Cmd/Ctrl+F. Cards enable the shortcut by default. On pages with multiple searches, set `enableFindShortcut={false}` on secondary cards so the intended search owns the shortcut. If multiple searches opt in, the first registration owns the shortcut until it unmounts or is disabled. Browser Find handles the shortcut when the owner is already focused or cannot be focused.

Pass `inputRef` if the page also needs to focus the input. For an existing custom input, `useTableSearchShortcut(inputRef, enabled)` adds the same shortcut behavior.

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
