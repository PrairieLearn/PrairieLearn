import type { RowData } from '@tanstack/react-table';
import clsx from 'clsx';
import { type ReactNode, type Ref, useEffect, useId, useState } from 'react';
import Button from 'react-bootstrap/Button';
import Dropdown from 'react-bootstrap/Dropdown';

import type { TanstackTableColumn, TanstackTableInstance } from '../tanstack-table.js';

import { ExpandableCheckboxGroup } from './ExpandableCheckboxGroup.js';

interface ColumnMenuItemProps<RowDataModel extends RowData> {
  column: TanstackTableColumn<RowDataModel>;
  onPinningBoundary: boolean;
  onTogglePin: (columnId: string) => void;
  className?: string;
}

function ColumnLeafItem<RowDataModel extends RowData>({
  column,
  onPinningBoundary = false,
  onTogglePin,
  className,
}: ColumnMenuItemProps<RowDataModel>) {
  if (!column.getCanHide()) return null;

  // Use meta.label if available, otherwise fall back to header or column.id
  const header =
    column.columnDef.meta?.label ??
    (typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id);

  return (
    <div
      key={column.id}
      className={clsx('px-2 py-1 d-flex align-items-center justify-content-between', className)}
    >
      <label className="form-check me-auto text-nowrap d-flex align-items-stretch">
        <input
          type="checkbox"
          className="form-check-input"
          checked={column.getIsVisible()}
          disabled={!column.getCanHide()}
          aria-label={column.getIsVisible() ? `Hide '${header}' column` : `Show '${header}' column`}
          aria-describedby={`${column.id}-label`}
          onChange={column.getToggleVisibilityHandler()}
        />
        <span className="form-check-label ms-2" id={`${column.id}-label`}>
          {header}
        </span>
      </label>
      <button
        type="button"
        // Since the HTML changes, but we want to refocus the pin button, we track
        // the active pin button and refocuses it when the column manager is rerendered.
        id={`${column.id}-pin`}
        className={clsx(
          'btn btn-sm btn-ghost ms-2',
          (!column.getCanPin() || !onPinningBoundary) && 'invisible',
        )}
        aria-label={
          column.getIsPinned() ? `Unfreeze '${header}' column` : `Freeze '${header}'  column`
        }
        title={column.getIsPinned() ? 'Unfreeze column' : 'Freeze column'}
        data-bs-toggle="tooltip"
        onClick={() => onTogglePin(column.id)}
      >
        <i className={`bi ${column.getIsPinned() ? 'bi-x' : 'bi-snow'}`} aria-hidden="true" />
      </button>
    </div>
  );
}

function ColumnGroupItem<RowDataModel extends RowData>({
  column,
  table,
  onTogglePin,
  getIsOnPinningBoundary,
}: {
  column: TanstackTableColumn<RowDataModel>;
  table: TanstackTableInstance<RowDataModel>;
  onTogglePin: (columnId: string) => void;
  getIsOnPinningBoundary: (columnId: string) => boolean;
}) {
  const leafColumns = column.getLeafColumns();
  const visibleLeafColumns = leafColumns.filter((c) => c.getIsVisible());
  const isAllVisible = visibleLeafColumns.length === leafColumns.length;
  const isSomeVisible = visibleLeafColumns.length > 0 && !isAllVisible;

  // Use meta.label if available, otherwise fall back to header or column.id
  const header =
    column.columnDef.meta?.label ??
    (typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id);

  const handleToggleVisibility = () => {
    const targetVisibility = !isAllVisible;
    // Batch all visibility changes into a single update
    // Doing rapid state updates caused the state updates to not be applied correctly.
    // See https://github.com/PrairieLearn/PrairieLearn/pull/13989
    table.setColumnVisibility((old) => {
      const newVisibility = { ...old };
      leafColumns.forEach((col) => {
        if (col.getCanHide()) {
          newVisibility[col.id] = targetVisibility;
        }
      });
      return newVisibility;
    });
  };

  return (
    <ExpandableCheckboxGroup
      label={header}
      checked={isAllVisible}
      indeterminate={isSomeVisible}
      aria-label={`Toggle visibility for group '${header}'`}
      onToggle={handleToggleVisibility}
    >
      {column.columns.map((childCol) => (
        <ColumnItem
          key={childCol.id}
          column={childCol}
          table={table}
          getIsOnPinningBoundary={getIsOnPinningBoundary}
          onTogglePin={onTogglePin}
        />
      ))}
    </ExpandableCheckboxGroup>
  );
}

function ColumnItem<RowDataModel extends RowData>({
  column,
  table,
  onTogglePin,
  getIsOnPinningBoundary,
}: {
  column: TanstackTableColumn<RowDataModel>;
  table: TanstackTableInstance<RowDataModel>;
  onTogglePin: (columnId: string) => void;
  getIsOnPinningBoundary: (columnId: string) => boolean;
}) {
  if (column.columns.length > 0) {
    return (
      <ColumnGroupItem
        column={column}
        table={table}
        getIsOnPinningBoundary={getIsOnPinningBoundary}
        onTogglePin={onTogglePin}
      />
    );
  }
  return (
    <ColumnLeafItem
      column={column}
      onPinningBoundary={getIsOnPinningBoundary(column.id)}
      onTogglePin={onTogglePin}
    />
  );
}

interface ColumnManagerProps<RowDataModel extends RowData> {
  table: TanstackTableInstance<RowDataModel>;
  topContent?: ReactNode;
  viewActions?: {
    toggleRef: Ref<HTMLButtonElement>;
    defaultFrozenColumns: string[];
    isDirty: boolean;
    disabled: boolean;
    onSave: () => void;
    onReset: () => void;
    onRemove?: () => void;
  };
}

/**
 * Ponyfill for `Array.prototype.findLastIndex`, which is not available in the
 * `ES2022` TypeScript lib that we're currently using.
 */
function findLastIndex<T>(arr: T[], predicate: (value: T, index: number) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (predicate(arr[i], i)) {
      return i;
    }
  }
  return -1;
}

export function ColumnManager<RowDataModel extends RowData>({
  table,
  topContent,
  viewActions,
}: ColumnManagerProps<RowDataModel>) {
  const [activeElementId, setActiveElementId] = useState<string | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const changesId = useId();

  function closeAndRun(action: () => void) {
    return () => {
      setDropdownOpen(false);
      action();
    };
  }

  const handleTogglePin = (columnId: string) => {
    const currentStart = table.state.columnPinning.start;
    const isPinned = currentStart.includes(columnId);
    const allLeafColumns = table.getAllLeafColumns();
    const currentColumnIndex = allLeafColumns.findIndex((c) => c.id === columnId);
    let newStart: string[];
    if (isPinned) {
      // Keep utility columns frozen only when the application pinned them. A saved
      // view can also pin them temporarily as part of a longer prefix.
      const defaultFrozenColumns =
        viewActions?.defaultFrozenColumns ?? table.initialState.columnPinning.start;
      const previousFrozenColumnIndex = findLastIndex(
        allLeafColumns,
        (c, index) =>
          index < currentColumnIndex && (c.getCanHide() || defaultFrozenColumns.includes(c.id)),
      );
      newStart = allLeafColumns.slice(0, previousFrozenColumnIndex + 1).map((c) => c.id);
    } else {
      // Pin all columns before the current column.
      const precedingColumns = allLeafColumns.slice(0, currentColumnIndex + 1);
      newStart = precedingColumns.map((c) => c.id);
    }
    table.setColumnPinning({ start: newStart, end: [] });
    setActiveElementId(`${columnId}-pin`);
  };

  const isVisibilityChanged = Object.entries(table.state.columnVisibility).some(([key, value]) => {
    return value !== table.initialState.columnVisibility[key];
  });

  const initialPinning = table.initialState.columnPinning.start;
  const currentPinning = table.state.columnPinning.start;
  const isPinningChanged =
    initialPinning.length !== currentPinning.length ||
    initialPinning.some((id) => !currentPinning.includes(id));
  const showResetButton = !viewActions && (isVisibilityChanged || isPinningChanged);
  const showViewActions = viewActions && (viewActions.isDirty || !!viewActions.onRemove);

  const allLeafColumns = table.getAllLeafColumns();
  const pinnedMenuColumns = allLeafColumns.filter(
    (c) => c.getCanHide() && c.getIsPinned() === 'start',
  );
  // Only the first unpinned menu column can be pinned, so we only need to find the first one
  const firstUnpinnedMenuColumn = allLeafColumns.find(
    (c) => c.getCanHide() && c.getIsPinned() !== 'start',
  );

  // Determine if a column is on the pinning boundary (can toggle its pin state).
  // - Columns in a group cannot be pinned
  // - Columns after a group cannot be pinned
  // - Only the last pinned menu column can be unpinned
  // - Only the first unpinned menu column can be pinned
  const getIsOnPinningBoundary = (columnId: string) => {
    const column = allLeafColumns.find((c) => c.id === columnId);
    if (!column) return false;

    // Columns in a group cannot be pinned
    if (column.parent) return false;

    // Check if any column at or before this one in the full column order is in a group
    const columnIdx = allLeafColumns.findIndex((c) => c.id === columnId);
    const hasGroupAtOrBefore = allLeafColumns.slice(0, columnIdx + 1).some((c) => c.parent);

    if (column.getIsPinned() === 'start') {
      // Only the last pinned menu column can be unpinned
      return columnId === pinnedMenuColumns[pinnedMenuColumns.length - 1]?.id;
    } else {
      // Cannot pin if there's a group at or before this column
      if (hasGroupAtOrBefore) return false;
      // Only the first unpinned menu column can be pinned
      return columnId === firstUnpinnedMenuColumn?.id;
    }
  };

  // Get root columns (for showing hierarchy), but filter to only show unpinned ones
  // We'll show pinned columns separately in the "Frozen columns" section
  const unpinnedRootColumns = table.getAllColumns().filter((c) => {
    if (c.depth !== 0) return false;
    // A root column is considered unpinned if all its leaf columns are unpinned
    const leafCols = c.getLeafColumns();
    return (
      leafCols.length > 0 &&
      leafCols.every((leaf) => leaf.getIsPinned() !== 'start' && c.getCanHide())
    );
  });

  useEffect(() => {
    // When we use the pin or reset button, we want to refocus to another element.
    // We want this in a useEffect so that this code runs after the component re-renders.

    if (activeElementId) {
      document.getElementById(activeElementId)?.focus();
    }
  }, [activeElementId]);

  const hasHideableColumns = allLeafColumns.some((c) => c.getCanHide());
  if (!hasHideableColumns && !topContent && !showViewActions) return null;

  const hasColumns = pinnedMenuColumns.length > 0 || unpinnedRootColumns.length > 0;

  return (
    <Dropdown
      autoClose="outside"
      show={dropdownOpen}
      onToggle={(isOpen, _meta) => setDropdownOpen(isOpen)}
    >
      <Dropdown.Toggle
        // We assume that this component will only appear once per page. If that changes,
        // we'll need to do something to ensure ID uniqueness here.
        ref={viewActions?.toggleRef}
        id="column-manager"
        variant="tanstack-table"
        aria-describedby={viewActions?.isDirty ? changesId : undefined}
        title={viewActions?.isDirty ? 'Unsaved view changes' : undefined}
      >
        <i className="bi bi-view-list me-2" aria-hidden="true" /> View{' '}
      </Dropdown.Toggle>
      {viewActions?.isDirty && (
        <span
          id={changesId}
          className="pl-ui-table-view-dot position-absolute rounded-circle bg-primary pe-none"
        >
          <span className="visually-hidden">Unsaved view changes</span>
        </span>
      )}
      <Dropdown.Menu
        className={viewActions ? 'pl-ui-table-view-menu' : undefined}
        style={viewActions ? undefined : { maxHeight: '60vh', overflowY: 'auto' }}
      >
        <div className="overflow-y-auto">
          {topContent && (
            <>
              {topContent}
              {(hasColumns || showResetButton) && <Dropdown.Divider />}
            </>
          )}
          {pinnedMenuColumns.length > 0 && (
            <>
              <div className="px-2 py-1 text-muted small" role="presentation">
                Frozen columns
              </div>
              <div role="group">
                {/* Only leaf columns can be pinned in the current implementation. */}
                {pinnedMenuColumns.map((column, index) => {
                  return (
                    <ColumnLeafItem
                      key={column.id}
                      column={column}
                      onPinningBoundary={index === pinnedMenuColumns.length - 1}
                      onTogglePin={handleTogglePin}
                    />
                  );
                })}
              </div>
              {(unpinnedRootColumns.length > 0 || showResetButton) && <Dropdown.Divider />}
            </>
          )}
          {unpinnedRootColumns.length > 0 && (
            <>
              <div role="group">
                {unpinnedRootColumns.map((column) => {
                  return (
                    <ColumnItem
                      key={column.id}
                      column={column}
                      table={table}
                      getIsOnPinningBoundary={getIsOnPinningBoundary}
                      onTogglePin={handleTogglePin}
                    />
                  );
                })}
              </div>
              {showResetButton && <Dropdown.Divider />}
            </>
          )}
          {showResetButton && (
            <div className="px-2 py-1">
              <Button
                variant="secondary"
                size="sm"
                className="w-100"
                aria-label="Reset all columns to default visibility and pinning"
                onClick={() => {
                  table.resetColumnVisibility();
                  table.resetColumnPinning();
                  // Move focus to the column manager button after resetting.
                  setActiveElementId('column-manager');
                }}
              >
                <i className="bi bi-arrow-counterclockwise me-2" aria-hidden="true" />
                Reset view
              </Button>
            </div>
          )}
        </div>
        {showViewActions && (
          <div className="flex-shrink-0">
            {(hasColumns || topContent) && <Dropdown.Divider />}
            {viewActions.isDirty && (
              <>
                <Dropdown.Item
                  as="button"
                  className="text-primary"
                  disabled={viewActions.disabled}
                  onClick={closeAndRun(viewActions.onSave)}
                >
                  <i className="bi bi-bookmark me-2" aria-hidden="true" />
                  Save as default
                </Dropdown.Item>
                <Dropdown.Item
                  as="button"
                  disabled={viewActions.disabled}
                  onClick={closeAndRun(viewActions.onReset)}
                >
                  <i className="bi bi-arrow-counterclockwise me-2" aria-hidden="true" />
                  Discard changes
                </Dropdown.Item>
              </>
            )}
            {viewActions.onRemove && (
              <Dropdown.Item
                as="button"
                className="text-danger"
                disabled={viewActions.disabled}
                onClick={closeAndRun(viewActions.onRemove)}
              >
                <i className="bi bi-trash me-2" aria-hidden="true" />
                Restore original layout
              </Dropdown.Item>
            )}
          </div>
        )}
      </Dropdown.Menu>
    </Dropdown>
  );
}
