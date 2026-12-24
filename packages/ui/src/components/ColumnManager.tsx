import type { RowData } from '@tanstack/react-table';
import clsx from 'clsx';
import { type ReactNode, type Ref, useEffect, useId, useState } from 'react';
import Button from 'react-bootstrap/Button';
import Dropdown from 'react-bootstrap/Dropdown';

import {
  type TableViewLayout,
  resolveFrozenColumns,
  setFrozenColumns,
} from '../table-view-preferences.js';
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
    layout: TableViewLayout;
    isDirty: boolean;
    disabled: boolean;
    onSave: () => void;
    onReset: () => void;
    onRemove?: () => void;
  };
}

export function ColumnManager<RowDataModel extends RowData>({
  table,
  topContent,
  viewActions,
}: ColumnManagerProps<RowDataModel>) {
  const [focusTarget, setFocusTarget] = useState<{ id: string } | null>(null);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const changesId = useId();

  function closeAndRun(action: () => void) {
    return () => {
      setDropdownOpen(false);
      action();
    };
  }

  const allLeafColumns = table.getAllLeafColumns();
  const layout = viewActions?.layout;
  const handleTogglePin = (columnId: string) => {
    const { start } = table.state.columnPinning;
    const requested = start.includes(columnId) ? start.filter((id) => id !== columnId) : [columnId];
    const columns =
      layout?.columns ??
      new Map(allLeafColumns.map((column) => [column.id, { canFreeze: column.getCanHide() }]));
    // With a saved view, initialState can include temporary pins that are absent from the application layout.
    const fixed = layout?.defaultView.columnPinning.start ?? table.initialState.columnPinning.start;
    setFrozenColumns(table, resolveFrozenColumns(columns, requested, fixed), layout?.columns);
    setFocusTarget({ id: `${columnId}-pin` });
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

  const pinnedMenuColumns = allLeafColumns.filter(
    (c) => c.getCanHide() && c.getIsPinned() === 'start',
  );
  // Only the last frozen and first unfrozen menu columns can move the boundary.
  const firstUnpinned = allLeafColumns.find((c) => c.getCanHide() && c.getIsPinned() !== 'start');
  const getIsOnPinningBoundary = (columnId: string) => {
    if (columnId !== firstUnpinned?.id) return false;
    if (layout) return layout.columns.get(columnId)?.canFreeze ?? false;
    return !allLeafColumns
      .slice(0, allLeafColumns.indexOf(firstUnpinned) + 1)
      .some((c) => c.parent);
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

  // Moving a column between the two sections remounts its button, even when
  // the same column is frozen and unfrozen in succession.
  useEffect(() => {
    if (focusTarget) document.getElementById(focusTarget.id)?.focus();
  }, [focusTarget]);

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
                      onPinningBoundary={
                        index === pinnedMenuColumns.length - 1 &&
                        (!layout || !!layout.columns.get(column.id)?.canFreeze)
                      }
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
                  setFocusTarget({ id: 'column-manager' });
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
                  type="button"
                  disabled={viewActions.disabled}
                  onClick={closeAndRun(viewActions.onSave)}
                >
                  <i className="bi bi-bookmark me-2" aria-hidden="true" />
                  Save as default
                </Dropdown.Item>
                <Dropdown.Item
                  as="button"
                  type="button"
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
                type="button"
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
