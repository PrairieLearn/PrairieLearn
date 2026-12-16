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

export interface TableViewLayout {
  defaultView: TableViewPreferences;
  savedView: TableViewPreferences | null;
  /** Wrappers can add transient columns after the application declares its layout. */
  columnIds: ReadonlySet<string>;
}

function clampWidth(width: number, column: { minSize?: number; maxSize?: number }) {
  return Math.min(Math.max(column.minSize ?? 0, width), column.maxSize ?? Infinity);
}

/**
 * Resolve before creating the table so the server and first client render agree.
 * A saved pin boundary expands to include any leading utility columns present today.
 */
export function resolveTableView<TData extends RowData>(
  options: TableViewOptions<TData>,
  defaults: TableViewPreferences,
  saved: TableViewPreferences | null,
): TableViewLayout {
  const columnIds = new Set<string>();
  const columnVisibility = { ...defaults.columnVisibility };
  const columnSizing = { ...defaults.columnSizing };
  const prefix: string[] = [];
  let frozenCount = 0;
  let canFreeze = options.enableColumnPinning !== false;

  const visit = (columns: readonly TanstackTableColumnDef<TData>[]) => {
    for (const definition of columns) {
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
      if (managed) columnIds.add(id);
      if (!saved) continue;
      const canHide = options.enableHiding !== false && column.enableHiding !== false;
      if (managed && canHide && Object.hasOwn(saved.columnVisibility, id)) {
        columnVisibility[id] = saved.columnVisibility[id];
      }
      const width = saved.columnSizing[id];
      if (
        managed &&
        options.enableColumnResizing !== false &&
        column.enableResizing !== false &&
        Number.isFinite(width) &&
        width > 0
      ) {
        columnSizing[id] = clampWidth(width, column);
      }

      if (!canFreeze) continue;
      prefix.push(id);
      if (!canHide || !managed || column.enablePinning === false) {
        if (defaults.columnPinning.start.includes(id)) frozenCount = prefix.length;
        if (canHide && column.enablePinning === false) canFreeze = false;
      } else if (saved.columnPinning.start.includes(id)) {
        frozenCount = prefix.length;
      }
    }
  };
  visit(options.columns);
  const columnPinning =
    options.enableColumnPinning === false || options.enableHiding === false
      ? defaults.columnPinning
      : { start: prefix.slice(0, frozenCount), end: defaults.columnPinning.end };
  return {
    columnIds,
    defaultView: defaults,
    savedView: saved ? { columnVisibility, columnSizing, columnPinning } : null,
  };
}

/** Compare effective values, including TanStack's size limits and implicit visibility. */
export function getTableViewState<TData extends RowData>(
  table: TanstackTableInstance<TData>,
  { defaultView: defaults, savedView, columnIds }: TableViewLayout,
) {
  const baseline = savedView ?? defaults;
  const columnVisibility: ColumnVisibilityState = {};
  const columnSizing: ColumnSizingState = {};
  const start: string[] = [];
  let isDirty = false;
  let canFreeze = true;
  for (const column of table.getAllLeafColumns()) {
    const { id, columnDef } = column;
    if (column.parent) canFreeze = false;
    if (!columnIds.has(id)) continue;
    if (column.getCanHide()) {
      const visible = column.getIsVisible();
      if (visible !== (defaults.columnVisibility[id] ?? true)) columnVisibility[id] = visible;
      if (visible !== (baseline.columnVisibility[id] ?? true)) isDirty = true;
      if (!column.getCanPin()) canFreeze = false;
      if (canFreeze) {
        const pinned = column.getIsPinned() === 'start';
        if (pinned) start.push(id);
        if (pinned !== baseline.columnPinning.start.includes(id)) isDirty = true;
      }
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
  columnIds: ReadonlySet<string>,
) {
  const columnVisibility = { ...table.state.columnVisibility };
  const columnSizing = { ...table.state.columnSizing };
  for (const column of table.getAllLeafColumns()) {
    const { id } = column;
    if (!columnIds.has(id)) continue;
    if (column.getCanHide()) {
      // URL adapters serialize a list of visible IDs, so include implicit defaults.
      columnVisibility[id] = view.columnVisibility[id] ?? true;
    }
    if (column.getCanResize()) {
      if (Object.hasOwn(view.columnSizing, id)) columnSizing[id] = view.columnSizing[id];
      else delete columnSizing[id];
    }
  }
  if (table.options.enableHiding !== false) table.setColumnVisibility(columnVisibility);
  if (table.options.enableColumnResizing !== false) table.setColumnSizing(columnSizing);
  if (table.options.enableColumnPinning !== false && table.options.enableHiding !== false) {
    table.setColumnPinning(view.columnPinning);
  }
}
