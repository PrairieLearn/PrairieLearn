import {
  type ColumnPinningState,
  type ColumnVisibilityState,
  type RowData,
  type Updater,
  functionalUpdate,
} from '@tanstack/react-table';
import { parseAsArrayOf, parseAsString, useQueryStates } from 'nuqs';

import { resolveFrozenColumns } from '../table-view-preferences.js';

import {
  type TableViewCardOptions,
  type TableViewPreferencesOptions,
  useTableViewPreferences,
} from './use-table-view-preferences.js';

const columnIds = parseAsArrayOf(parseAsString);

/**
 * Opt into bookmarkable visibility and frozen columns inside a NuqsAdapter.
 * Each absent field independently inherits the saved or application layout.
 */
export function useTableViewQueryState<TData extends RowData>(
  options: TableViewPreferencesOptions<TData>,
  keys?: { columns?: string; frozen?: string },
) {
  const { tableOptions, cardOptions } = useTableViewPreferences(options);
  const { initialState } = tableOptions;
  const { columns, defaultView } = cardOptions;
  const hideableIds = Array.from(columns).flatMap(([id, column]) => (column.canHide ? [id] : []));
  const canFreeze = (id: string) => columns.get(id)?.canFreeze;

  // Keep only IDs in nuqs. A bookmark can outlive a change in the table's columns or permissions.
  const [query, setQuery] = useQueryStates(
    {
      columns: columnIds.withDefault(
        hideableIds.filter((id) => initialState.columnVisibility[id] !== false),
      ),
      frozen: columnIds.withDefault(initialState.columnPinning.start.filter(canFreeze)),
    },
    { urlKeys: keys },
  );
  const visible = new Set(query.columns);
  const columnVisibility = { ...initialState.columnVisibility };
  for (const id of hideableIds) columnVisibility[id] = visible.has(id);
  const columnPinning = {
    start: resolveFrozenColumns(columns, query.frozen, defaultView.columnPinning.start),
    end: defaultView.columnPinning.end,
  };

  const queryCardOptions: TableViewCardOptions = {
    ...cardOptions,
    resetQuery: () => void setQuery(null),
  };
  return {
    tableOptions: {
      ...tableOptions,
      state: { columnVisibility, columnPinning },
      onColumnVisibilityChange(update: Updater<ColumnVisibilityState>) {
        const next = functionalUpdate(update, columnVisibility);
        void setQuery({ columns: hideableIds.filter((id) => next[id] !== false) });
      },
      onColumnPinningChange(update: Updater<ColumnPinningState>) {
        const next = functionalUpdate(update, columnPinning);
        void setQuery({ frozen: next.start.filter(canFreeze) });
      },
    },
    cardOptions: queryCardOptions,
  };
}
