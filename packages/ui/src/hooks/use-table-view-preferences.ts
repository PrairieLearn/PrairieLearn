import type { ColumnSizingState, RowData } from '@tanstack/react-table';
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
}

export interface TableViewPreferencesOptions<TData extends RowData>
  extends TableViewOptions<TData>, ViewActions {
  defaultView?: Partial<TableViewPreferences>;
  savedView: TableViewPreferences | null;
}

export interface TableViewCardOptions extends ViewActions, TableViewLayout {
  onAutoSize: (sizes: ColumnSizingState) => void;
  resetQuery?: () => void;
}

/**
 * Use tableOptions when creating the table and pass cardOptions to the card's
 * viewPreferences prop. The application owns the saved value and persistence.
 */
export function useTableViewPreferences<TData extends RowData>({
  defaultView,
  savedView,
  onSave,
  onDelete,
  description,
  updateDescription,
  removeDescription,
  isPending,
  ...options
}: TableViewPreferencesOptions<TData>) {
  const [measured, setMeasured] = useState<ColumnSizingState>({});
  const defaults = {
    columnVisibility: defaultView?.columnVisibility ?? {},
    columnSizing: { ...measured, ...defaultView?.columnSizing },
    columnPinning: defaultView?.columnPinning ?? { start: [], end: [] },
  };
  const layout = resolveTableView(options, defaults, savedView);
  const initialState = layout.savedView ?? layout.defaultView;
  const cardOptions: TableViewCardOptions = {
    ...layout,
    onSave,
    onDelete,
    description,
    updateDescription,
    removeDescription,
    isPending,
    onAutoSize: setMeasured,
  };
  return { tableOptions: { ...options, initialState }, cardOptions };
}
