import type {
  ColumnPinningState,
  ColumnSizingState,
  ColumnVisibilityState,
  RowData,
} from '@tanstack/react-table';

import type { TanstackTableColumnDef, TanstackTableInstance } from './tanstack-table.js';

/** The user-editable layout only. Visibility and widths are overrides of the application defaults. */
export interface TableViewPreferences {
  columnVisibility: ColumnVisibilityState;
  columnSizing: ColumnSizingState;
  columnPinning: ColumnPinningState;
}

export interface TableViewOptions<TData extends RowData> {
  columns: readonly TanstackTableColumnDef<TData>[];
  defaultColumn?: Partial<TanstackTableColumnDef<TData>>;
  enableHiding?: boolean;
  enableColumnPinning?: boolean;
  enableColumnResizing?: boolean;
}

interface ViewColumn {
  managed: boolean;
  canHide: boolean;
  canFreeze: boolean;
}

export interface TableViewLayout {
  defaultView: TableViewPreferences;
  savedView: TableViewPreferences | null;
  /** Includes declared utility columns, but not columns added later by a wrapper. */
  columns: ReadonlyMap<string, ViewColumn>;
}

function clampWidth(width: number, column: { minSize?: number; maxSize?: number }) {
  return Math.min(Math.max(column.minSize ?? 0, width), column.maxSize ?? Infinity);
}

/**
 * A saved view, bookmark or menu action names a boundary in the current column order.
 * Leading utility columns follow that boundary unless the application always freezes them.
 */
export function resolveFrozenColumns(
  columns: ReadonlyMap<string, Pick<ViewColumn, 'canFreeze'>>,
  requested: readonly string[],
  fixed: readonly string[],
) {
  const requestedIds = new Set(requested);
  const fixedIds = new Set(fixed);
  const prefix: string[] = [];
  let frozenCount = 0;
  for (const [id, column] of columns) {
    prefix.push(id);
    if ((column.canFreeze ? requestedIds : fixedIds).has(id)) frozenCount = prefix.length;
  }
  return prefix.slice(0, frozenCount);
}

/** A wrapper can add columns after the layout was resolved. Keep their live pins on either side. */
export function setFrozenColumns<TData extends RowData>(
  table: TanstackTableInstance<TData>,
  start: string[],
  columns?: TableViewLayout['columns'],
) {
  const live = table.state.columnPinning;
  const nextStart = columns
    ? table
        .getAllLeafColumns()
        .map(({ id }) => id)
        .filter((id) => (columns.has(id) ? start : live.start).includes(id))
    : start;
  table.setColumnPinning({ start: nextStart, end: live.end });
}

/** Resolve before creating the table so the server and first client render agree. */
export function resolveTableView<TData extends RowData>(
  options: TableViewOptions<TData>,
  defaults: TableViewPreferences,
  saved: TableViewPreferences | null,
): TableViewLayout {
  const columns = new Map<string, ViewColumn>();
  const columnVisibility = { ...defaults.columnVisibility };
  const columnSizing = { ...defaults.columnSizing };
  let canFreeze = options.enableColumnPinning !== false;

  const visit = (definitions: readonly TanstackTableColumnDef<TData>[]) => {
    for (const definition of definitions) {
      if ('columns' in definition && definition.columns?.length) {
        // ColumnManager does not allow freezing columns in or following a group.
        canFreeze = false;
        visit(definition.columns);
        continue;
      }

      // Match TanStack's ID resolution, including deep accessor keys.
      const column = { ...options.defaultColumn, ...definition };
      const id =
        column.id ??
        ('accessorKey' in column ? String(column.accessorKey).replaceAll('.', '_') : undefined) ??
        (typeof column.header === 'string' ? column.header : undefined);
      if (!id) continue;
      const managed = !column.meta?.excludeFromViewPreferences;
      const canHide = managed && options.enableHiding !== false && column.enableHiding !== false;
      if (canHide && column.enablePinning === false) canFreeze = false;
      columns.set(id, { managed, canHide, canFreeze: canHide && canFreeze });
      if (!saved || !managed) continue;
      if (canHide && Object.hasOwn(saved.columnVisibility, id)) {
        columnVisibility[id] = saved.columnVisibility[id];
      }
      const width = saved.columnSizing[id];
      if (
        options.enableColumnResizing !== false &&
        column.enableResizing !== false &&
        Number.isFinite(width) &&
        width > 0
      ) {
        columnSizing[id] = clampWidth(width, column);
      }
    }
  };
  visit(options.columns);

  if (!saved) return { columns, defaultView: defaults, savedView: null };
  const columnPinning = {
    start: resolveFrozenColumns(columns, saved.columnPinning.start, defaults.columnPinning.start),
    end: defaults.columnPinning.end,
  };
  return {
    columns,
    defaultView: defaults,
    savedView: { columnVisibility, columnSizing, columnPinning },
  };
}

/** Compare effective values, including TanStack's size limits and implicit visibility. */
export function getTableViewState<TData extends RowData>(
  table: TanstackTableInstance<TData>,
  { defaultView: defaults, savedView, columns }: TableViewLayout,
) {
  const baseline = savedView ?? defaults;
  const columnVisibility: ColumnVisibilityState = {};
  const columnSizing: ColumnSizingState = {};
  const start: string[] = [];
  let isDirty = false;
  for (const column of table.getAllLeafColumns()) {
    const { id, columnDef } = column;
    const settings = columns.get(id);
    if (!settings?.managed) continue;
    if (settings.canHide) {
      const visible = column.getIsVisible();
      if (visible !== (defaults.columnVisibility[id] ?? true)) columnVisibility[id] = visible;
      if (visible !== (baseline.columnVisibility[id] ?? true)) isDirty = true;
    }
    if (settings.canFreeze) {
      const pinned = column.getIsPinned() === 'start';
      if (pinned) start.push(id);
      if (pinned !== baseline.columnPinning.start.includes(id)) isDirty = true;
    }
    if (column.getCanResize()) {
      // A drag may put an out-of-bounds value in columnSizing. Store the displayed width.
      const width = column.getSize();
      const original = defaults.columnSizing[id] ?? columnDef.size!;
      if (width !== clampWidth(original, columnDef)) columnSizing[id] = width;
      if (width !== clampWidth(baseline.columnSizing[id] ?? original, columnDef)) isDirty = true;
    }
  }
  const current: TableViewPreferences = {
    columnVisibility,
    columnSizing,
    columnPinning: { start, end: [] },
  };
  return { current, isDirty };
}

/** Leave application-managed state alone, including temporary columns inserted by a wrapper. */
export function applyTableView<TData extends RowData>(
  table: TanstackTableInstance<TData>,
  view: TableViewPreferences,
  { columns, resetQuery }: Pick<TableViewLayout, 'columns'> & { resetQuery?: () => void },
) {
  const columnVisibility = { ...table.state.columnVisibility };
  const columnSizing = { ...table.state.columnSizing };
  for (const column of table.getAllLeafColumns()) {
    const { id } = column;
    const settings = columns.get(id);
    if (!settings?.managed) continue;
    if (settings.canHide) columnVisibility[id] = view.columnVisibility[id] ?? true;
    if (column.getCanResize()) {
      if (Object.hasOwn(view.columnSizing, id)) columnSizing[id] = view.columnSizing[id];
      else delete columnSizing[id];
    }
  }
  if (table.options.enableColumnResizing !== false) table.setColumnSizing(columnSizing);
  if (resetQuery) {
    // Clear controlled fields together. After deletion their old defaults may still be in scope.
    resetQuery();
    return;
  }
  if (table.options.enableHiding !== false) table.setColumnVisibility(columnVisibility);
  if (table.options.enableColumnPinning !== false && table.options.enableHiding !== false) {
    setFrozenColumns(table, view.columnPinning.start, columns);
  }
}
