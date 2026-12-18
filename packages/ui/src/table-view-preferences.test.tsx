import { useQueryState } from 'nuqs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { TanstackTableCard } from './components/TanstackTable.js';
import { NuqsAdapter, parseAsColumnPinningState } from './components/nuqs.js';
import { useColumnVisibilityQueryState } from './hooks/use-column-visibility-query-state.js';
import { useTableViewPreferences } from './hooks/use-table-view-preferences.js';
import {
  type TableViewPreferences,
  getTableViewState,
  resolveTableView,
} from './table-view-preferences.js';
import { createTanstackTableColumnHelper, useTanstackTable } from './tanstack-table.js';

const data = [{ name: 'Ada', status: 'Joined', contact: { email: 'a@example.com' } }];
const helper = createTanstackTableColumnHelper<(typeof data)[number]>();
const columns = helper.columns([
  helper.display({ id: 'select', enableHiding: false, meta: { excludeFromViewPreferences: true } }),
  helper.accessor('name', { header: 'Name', minSize: 80, maxSize: 200 }),
  helper.group({
    header: 'Details',
    columns: helper.columns([
      helper.accessor('contact.email', { header: 'Email' }),
      helper.accessor('status', { header: 'Status', enableResizing: false }),
    ]),
  }),
]);
const defaults: TableViewPreferences = {
  columnVisibility: { status: false },
  columnSizing: {},
  columnPinning: { start: ['select'], end: [] },
};
const savedView: TableViewPreferences = {
  columnVisibility: { contact_email: false, status: true },
  columnSizing: { name: 180 },
  columnPinning: { start: ['name'], end: [] },
};

function Students() {
  const view = useTableViewPreferences({
    columns,
    defaultView: { columnVisibility: defaults.columnVisibility },
    savedView,
    onSave: vi.fn(),
    onDelete: vi.fn(),
  });
  const { initialState } = view.tableOptions;
  const { columnVisibility, setColumnVisibility } = useColumnVisibilityQueryState(
    ['name', 'contact_email', 'status'],
    { defaultVisibility: initialState.columnVisibility, emptyValue: 'none' },
  );
  const [columnPinning, setColumnPinning] = useQueryState(
    'frozen',
    parseAsColumnPinningState.withDefault(initialState.columnPinning),
  );
  const table = useTanstackTable({
    data,
    ...view.tableOptions,
    state: { columnVisibility, columnPinning },
    onColumnVisibilityChange: setColumnVisibility,
    onColumnPinningChange: setColumnPinning,
  });
  return (
    <TanstackTableCard
      table={table}
      viewPreferences={view.cardOptions}
      title="Students"
      singularLabel="student"
      pluralLabel="students"
      globalFilter={{ placeholder: 'Search students' }}
      statusContent={
        <output>{table.getColumn('name')?.getIsPinned() ? 'Frozen' : 'Unfrozen'}</output>
      }
      tableOptions={{ virtualized: false }}
    />
  );
}

function renderStudents(search: string) {
  return renderToStaticMarkup(
    <NuqsAdapter search={search}>
      <Students />
    </NuqsAdapter>,
  );
}

describe('table view preferences', () => {
  it('applies the saved layout on the server and overrides only the fields in the URL', () => {
    const initial = renderStudents('?sort=name:asc');
    expect(initial).toContain('>Status<');
    expect(initial).not.toContain('>Email<');
    expect(initial).toContain('aria-valuenow="180"');
    expect(initial).toContain('>Frozen<');

    const linked = renderStudents('?columns=name,contact_email');
    expect(linked).toContain('>Email<');
    expect(linked).not.toContain('>Status<');
    expect(linked).toContain('aria-valuenow="180"');
    expect(linked).toContain('>Frozen<');
  });

  it('treats explicit empty columns and frozen parameters as overrides of saved defaults', () => {
    const unfrozen = renderStudents('?frozen=');
    expect(unfrozen).toContain('>Unfrozen<');
    expect(unfrozen).not.toContain('>Email<');
    expect(unfrozen).toContain('aria-valuenow="180"');

    const hidden = renderStudents('?columns=');
    expect(hidden).not.toContain('>Name<');
    expect(hidden).not.toContain('>Status<');
    expect(hidden).toContain('data-column-id="select"');
    expect(hidden).toContain('>Frozen<');
  });

  it('ignores obsolete and protected settings and reconstructs the frozen prefix up to a group', () => {
    const view = resolveTableView({ columns }, defaults, {
      columnVisibility: { select: false, removed: false, contact_email: false },
      columnSizing: { name: 250, select: 80, removed: 140, status: 90 },
      columnPinning: { start: ['name', 'removed', 'contact_email'], end: [] },
    });
    expect(view.savedView).toEqual({
      columnVisibility: { status: false, contact_email: false },
      columnSizing: { name: 200 },
      columnPinning: { start: ['select', 'name'], end: [] },
    });
  });

  it('respects table and default column capabilities even with an older saved layout', () => {
    expect(
      resolveTableView(
        {
          columns,
          enableColumnResizing: false,
          defaultColumn: { enableHiding: false },
        },
        defaults,
        savedView,
      ).savedView,
    ).toEqual(defaults);
  });

  it('captures the displayed width and ignores extra columns inserted by a wrapper', () => {
    function Snapshot() {
      const table = useTanstackTable({
        data,
        columns: [...columns, helper.display({ id: 'matches', enableHiding: false })],
        state: {
          columnSizing: { name: 300, select: 90, matches: 250 },
          columnVisibility: { status: false, select: false },
          columnPinning: { start: ['select', 'name'], end: [] },
          sorting: [{ id: 'name', desc: true }],
          rowSelection: { 0: true },
        },
      });
      const baseline = {
        ...defaults,
        columnSizing: { name: 200 },
        columnPinning: { start: ['select', 'name'], end: [] },
      };
      const { current, isDirty } = getTableViewState(
        table,
        resolveTableView({ columns }, defaults, baseline),
      );
      expect(isDirty).toBe(false);
      expect(current).toEqual({
        columnSizing: { name: 200 },
        columnVisibility: {},
        columnPinning: { start: ['name'], end: [] },
      });
      return null;
    }
    renderToStaticMarkup(<Snapshot />);
  });
});
