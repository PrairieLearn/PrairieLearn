import type { ColumnSizingState, RowData, SortingState } from '@tanstack/react-table';
import { useState } from 'react';

import {
  type TableViewLayout,
  type TableViewOptions,
  type TableViewPreferences,
  resolveTableView,
} from '../table-view-preferences.js';

interface ViewActions {
  onSave: (view: TableViewPreferences) => Promise<void>;
  onDelete: () => Promise<void>;
  description?: string;
  updateDescription?: string;
  removeDescription?: string;
  isPending?: boolean;
  /** Override the card's active filter indicator when the page renders its own controls. */
  hasActiveColumnFilters?: boolean;
}

export interface TableViewCardOptions extends ViewActions, TableViewLayout {
  onAutoSize: (sizes: ColumnSizingState) => void;
}

/**
 * Use tableOptions when creating the table and pass cardOptions to the card's
 * viewPreferences prop. The application owns the saved value and persistence.
 */
export function useTableViewPreferences<TData extends RowData>({
  defaultView,
  defaultSorting,
  savedView,
  onSave,
  onDelete,
  description,
  updateDescription,
  removeDescription,
  isPending,
  hasActiveColumnFilters,
  ...options
}: TableViewOptions<TData> &
  ViewActions & {
    defaultView?: Partial<TableViewPreferences>;
    /** Baseline for the sorting notice. Sorting is never part of a saved view. */
    defaultSorting?: SortingState;
    savedView: TableViewPreferences | null;
  }) {
  const [measured, setMeasured] = useState<ColumnSizingState>({});
  const defaults = {
    columnVisibility: defaultView?.columnVisibility ?? {},
    columnSizing: { ...measured, ...defaultView?.columnSizing },
    columnPinning: defaultView?.columnPinning ?? { start: [], end: [] },
  };
  const layout = resolveTableView(options, defaults, savedView);
  const initialView = layout.savedView ?? layout.defaultView;
  const initialState = defaultSorting ? { ...initialView, sorting: defaultSorting } : initialView;
  const cardOptions: TableViewCardOptions = {
    ...layout,
    onSave,
    onDelete,
    description,
    updateDescription,
    removeDescription,
    isPending,
    hasActiveColumnFilters,
    onAutoSize: setMeasured,
  };
  return { tableOptions: { ...options, initialState }, cardOptions };
}
