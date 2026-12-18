import { type RowData, flexRender } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import clsx from 'clsx';
import {
  type ComponentProps,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import OverlayTrigger from 'react-bootstrap/OverlayTrigger';
import Tooltip from 'react-bootstrap/Tooltip';
import { useDebouncedCallback } from 'use-debounce';

import { run } from '@prairielearn/run';

import type { TableViewCardOptions } from '../hooks/use-table-view-preferences.js';
import type {
  TanstackTableCell,
  TanstackTableHeader,
  TanstackTableInstance,
  TanstackTableRow,
} from '../tanstack-table.js';

import { ColumnManager } from './ColumnManager.js';
import { TableViewControls } from './TableViewControls.js';
import {
  TanstackTableDownloadButton,
  type TanstackTableDownloadButtonOptions,
} from './TanstackTableDownloadButton.js';
import { TanstackTableHeaderCell } from './TanstackTableHeaderCell.js';
import { useAutoSizeColumns } from './useAutoSizeColumns.js';

function TableCell<RowDataModel extends RowData>({
  cell,
  rowIdx,
  colIdx,
  canSort,
  canFilter,
  wrapText,
  pinned = false,
  handleGridKeyDown,
}: {
  cell: TanstackTableCell<RowDataModel>;
  rowIdx: number;
  colIdx: number;
  canSort: boolean;
  canFilter: boolean;
  wrapText: boolean;
  pinned?: boolean;
  handleGridKeyDown: (e: React.KeyboardEvent, rowIdx: number, colIdx: number) => void;
}) {
  return (
    <td
      key={cell.id}
      tabIndex={0}
      data-grid-cell-row={rowIdx}
      data-grid-cell-col={colIdx}
      className={clsx(!canSort && !canFilter && 'text-center')}
      style={{
        display: 'flex',
        width: cell.column.getSize(),
        minWidth: 0,
        maxWidth: cell.column.getSize(),
        flexShrink: 0,
        position: pinned ? 'sticky' : undefined,
        insetInlineStart: pinned ? cell.column.getStart() : undefined,
        verticalAlign: 'middle',
      }}
      onKeyDown={(e) => handleGridKeyDown(e, rowIdx, colIdx)}
    >
      <div
        style={{
          display: 'block',
          minWidth: 0,
          maxWidth: '100%',
          overflow: wrapText ? 'visible' : 'hidden',
          textOverflow: wrapText ? undefined : 'ellipsis',
          whiteSpace: wrapText ? 'normal' : 'nowrap',
          flex: '1 1 0%',
          width: 0, // Allow flex to control width, but start from 0
        }}
      >
        {flexRender(cell.column.columnDef.cell, cell.getContext())}
      </div>
    </td>
  );
}

const DefaultNoResultsState = (
  <TanstackTableEmptyState iconName="bi-search">
    No results found matching your search criteria.
  </TanstackTableEmptyState>
);

const DefaultEmptyState = (
  <TanstackTableEmptyState iconName="bi-eye-slash">No results found.</TanstackTableEmptyState>
);

interface TanstackTableProps<RowDataModel extends RowData> {
  table: TanstackTableInstance<RowDataModel>;
  title: string;
  virtualized?: boolean;
  filters?: Record<string, (props: { header: TanstackTableHeader<RowDataModel> }) => ReactNode>;
  rowHeight?: number;
  noResultsState?: ReactNode;
  emptyState?: ReactNode;
  scrollRef?: React.RefObject<HTMLDivElement | null> | null;
  onAutoSize?: TableViewCardOptions['onAutoSize'];
}

const DEFAULT_FILTER_MAP = {};
const MIN_SCROLLABLE_WIDTH = 128;

/**
 * A generic component that renders a full-width, resizeable Tanstack Table.
 * @param params
 * @param params.table - The table model
 * @param params.title - The title of the table
 * @param params.virtualized - Whether to virtualize rows and columns (defaults to true)
 * @param params.filters - The filters for the table
 * @param params.rowHeight - The height of the rows in the table
 * @param params.noResultsState - The no results state for the table
 * @param params.emptyState - The empty state for the table
 * @param params.scrollRef - Optional ref that will be attached to the scroll container element.
 * @param params.onAutoSize - Report measured widths without overwriting explicit column sizes.
 */
export function TanstackTable<RowDataModel extends RowData>({
  table,
  title,
  virtualized = true,
  filters = DEFAULT_FILTER_MAP,
  rowHeight = 42,
  noResultsState = DefaultNoResultsState,
  emptyState = DefaultEmptyState,
  scrollRef,
  onAutoSize,
}: TanstackTableProps<RowDataModel>) {
  const parentRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = scrollRef ?? parentRef;
  const [viewportWidth, setViewportWidth] = useState(Infinity);

  useLayoutEffect(() => {
    const viewport = scrollContainerRef.current;
    if (!viewport) return;

    // A table can be narrowed by a surrounding layout without a window resize.
    const measure = () => setViewportWidth(viewport.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => observer.disconnect();
  }, [scrollContainerRef]);

  const rows = [...table.getTopRows(), ...table.getCenterRows(), ...table.getBottomRows()];
  const rowVirtualizer = useVirtualizer({
    enabled: virtualized,
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
    measureElement: (el) => el?.getBoundingClientRect().height ?? rowHeight,
  });

  const visibleColumns = table.getVisibleLeafColumns();
  const centerColumns = visibleColumns.filter((col) => !col.getIsPinned());
  const startColumns = table.getStartVisibleLeafColumns();
  const pinnedCount = run(() => {
    if (table.getTotalSize() <= viewportWidth) return startColumns.length;

    // Keep the leading pins that fit and leave room to interact with scrolling columns.
    // The saved preference still determines column order and returns at wider widths.
    const maxPinnedWidth = viewportWidth - MIN_SCROLLABLE_WIDTH;
    let width = 0;
    const firstScrollingIndex = startColumns.findIndex((column) => {
      width += column.getSize();
      return width > maxPinnedWidth;
    });
    return firstScrollingIndex === -1 ? startColumns.length : firstScrollingIndex;
  });
  const releasedWidth = startColumns
    .slice(pinnedCount)
    .reduce((width, column) => width + column.getSize(), 0);

  const columnVirtualizer = useVirtualizer({
    enabled: virtualized,
    count: centerColumns.length,
    estimateSize: (index) => centerColumns[index]?.getSize(),
    // `useAutoSizeColumns` solves a different problem (happens once when the column set changes)
    // and we don't need to measure the cells themselves, so we can use the default estimateSize.
    getScrollElement: () => scrollContainerRef.current,
    horizontal: true,
    overscan: 3,
    // Released pins still render before the virtual list and now take up scroll distance.
    paddingStart: releasedWidth,
  });

  const virtualColumns = columnVirtualizer.getVirtualItems();

  const virtualPaddingLeft = run(() => {
    if (virtualized && virtualColumns.length > 0) {
      return virtualColumns[0].start - releasedWidth;
    }
    return null;
  });

  const virtualPaddingRight = run(() => {
    if (virtualized && virtualColumns.length > 0) {
      return (
        columnVirtualizer.getTotalSize() - (virtualColumns[virtualColumns.length - 1]?.end ?? 0)
      );
    }
    return null;
  });

  // Check if any column has wrapping enabled
  const hasWrappedColumns = table.getAllLeafColumns().some((col) => col.columnDef.meta?.wrapText);

  // Create callback for remeasuring after resize
  const handleResizeEnd = useMemo(() => {
    if (!hasWrappedColumns || !virtualized) return undefined;
    return () => rowVirtualizer.measure();
  }, [hasWrappedColumns, rowVirtualizer, virtualized]);

  const getVisibleCells = (row: TanstackTableRow<RowDataModel>) => [
    ...row.getStartVisibleCells(),
    ...row.getCenterVisibleCells(),
  ];

  const handleGridKeyDown = (e: React.KeyboardEvent, rowIdx: number, colIdx: number) => {
    const rowLength = getVisibleCells(rows[rowIdx]).length;
    const adjacentCells: Record<KeyboardEvent['key'], { row: number; col: number }> = {
      ArrowDown: {
        row: Math.min(rows.length - 1, rowIdx + 1),
        col: colIdx,
      },
      ArrowUp: {
        row: Math.max(0, rowIdx - 1),
        col: colIdx,
      },
      ArrowRight: {
        row: rowIdx,
        col: Math.min(rowLength - 1, colIdx + 1),
      },
      ArrowLeft: {
        row: rowIdx,
        col: Math.max(0, colIdx - 1),
      },
    };

    const next = adjacentCells[e.key];

    if (!next) {
      return;
    }

    // Only handle arrow keys if we're in the cell itself, not in an interactive element
    const target = e.target as HTMLElement;
    if (target.tagName === 'TD') {
      // If we are on the leftmost column, we should allow left scrolling.
      if (colIdx === 0 && e.key === 'ArrowLeft') {
        return;
      }

      // If we are on the top row, we should allow up scrolling.
      if (rowIdx === 0 && e.key === 'ArrowUp') {
        return;
      }

      // If we are on the rightmost column, we should allow right scrolling.
      if (colIdx === rowLength - 1 && e.key === 'ArrowRight') {
        return;
      }

      e.preventDefault();
      const selector = `[data-grid-cell-row="${next.row}"][data-grid-cell-col="${next.col}"]`;
      const nextCell = tableRef.current?.querySelector(selector) as HTMLElement | null;
      nextCell?.focus();
    }
  };

  const virtualRows = rowVirtualizer.getVirtualItems();

  const headerGroups = table.getHeaderGroups();

  const leafHeaderGroup = headerGroups[headerGroups.length - 1];

  const startPinnedHeaders = leafHeaderGroup.headers.filter(
    (header) => header.column.getIsPinned() === 'start',
  );
  const centerHeaders = leafHeaderGroup.headers.filter((header) => !header.column.getIsPinned());
  const centerHeadersToRender = virtualized
    ? virtualColumns
        .map((virtualColumn) => centerHeaders[virtualColumn.index])
        .filter((header): header is TanstackTableHeader<RowDataModel> => header != null)
    : centerHeaders;

  const isTableResizing = leafHeaderGroup.headers.some((header) => header.column.getIsResizing());

  // We toggle this here instead of in the parent since this component logically manages all UI for the table.
  useEffect(() => {
    document.body.classList.toggle('pl-ui-no-user-select', isTableResizing);
  }, [isTableResizing]);

  const hasAutoSized = useAutoSizeColumns(table, tableRef, filters, onAutoSize);

  // Re-measure the virtualizer when auto-sizing completes
  useEffect(() => {
    if (hasAutoSized && virtualized) {
      columnVirtualizer.measure();
    }
  }, [columnVirtualizer, hasAutoSized, virtualized]);

  const displayedCount = table.getRowModel().rows.length;
  const totalCount = table.getCoreRowModel().rows.length;
  const rowsToRender = virtualized
    ? virtualRows.map((virtualRow) => ({
        row: rows[virtualRow.index],
        rowIdx: virtualRow.index,
        virtualRow,
      }))
    : rows.map((row, rowIdx) => ({ row, rowIdx, virtualRow: undefined }));

  return (
    <div
      style={{ position: 'relative' }}
      className={clsx('d-flex flex-column', virtualized && 'h-100')}
    >
      <div
        ref={scrollContainerRef}
        data-testid="table-scroll-container"
        style={{
          ...(virtualized ? { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 } : {}),
          overflowX: 'auto',
          overflowAnchor: virtualized ? 'none' : undefined,
        }}
      >
        <div
          ref={tableRef}
          style={{
            position: 'relative',
            width: `max(${table.getTotalSize()}px, 100%)`,
          }}
        >
          <table
            className="table table-hover mb-0"
            style={{ display: 'grid', tableLayout: 'fixed' }}
            aria-label={title}
            role="grid"
          >
            <thead
              className={clsx('w-100 border-top', virtualized && 'position-sticky top-0')}
              style={{
                display: 'grid',
                zIndex: 1,
                borderBottom: 'var(--bs-border-width) solid rgba(0, 0, 0, 0.15)',
                boxShadow: '0 2px 8px rgba(0, 0, 0, 0.05)',
              }}
            >
              <tr
                key={leafHeaderGroup.id}
                className="d-flex w-100"
                style={{ minWidth: `${table.getTotalSize()}px` }}
              >
                {/* Start-pinned columns */}
                {startPinnedHeaders.map((header, index) => {
                  return (
                    <TanstackTableHeaderCell
                      key={header.id}
                      header={header}
                      filters={filters}
                      table={table}
                      handleResizeEnd={handleResizeEnd}
                      isPinned={index < pinnedCount ? 'start' : false}
                    />
                  );
                })}

                {/* Virtual padding for the start side of center columns */}
                {virtualPaddingLeft ? (
                  <th style={{ display: 'flex', width: virtualPaddingLeft }} />
                ) : null}

                {centerHeadersToRender.map((header) => (
                  <TanstackTableHeaderCell
                    key={header.id}
                    header={header}
                    filters={filters}
                    table={table}
                    handleResizeEnd={handleResizeEnd}
                    isPinned={false}
                  />
                ))}

                {/* Virtual padding for the end side of center columns */}
                {virtualPaddingRight ? (
                  <th style={{ display: 'flex', width: virtualPaddingRight }} />
                ) : null}

                {/* Filler to span remaining width */}
                <th
                  tabIndex={-1}
                  className="d-flex flex-grow-1 p-0"
                  style={{ minWidth: 0 }}
                  aria-hidden="true"
                />
              </tr>
            </thead>
            <tbody
              className={clsx('w-100', virtualized && 'position-relative')}
              style={{
                display: 'grid',
                ...(virtualized ? { height: `${rowVirtualizer.getTotalSize()}px` } : {}),
              }}
            >
              {rowsToRender.map(({ row, rowIdx, virtualRow }) => {
                const startPinnedCells = row.getStartVisibleCells();
                const centerCells = row.getCenterVisibleCells();
                const centerCellsToRender = virtualized
                  ? virtualColumns
                      .map((virtualColumn) => centerCells[virtualColumn.index])
                      .filter((cell): cell is TanstackTableCell<RowDataModel> => cell != null)
                  : centerCells;

                let currentColIdx = 0;

                return (
                  <tr
                    key={row.id}
                    ref={virtualRow ? (node) => rowVirtualizer.measureElement(node) : undefined}
                    data-index={virtualRow?.index}
                    className={clsx('d-flex w-100', virtualRow && 'position-absolute')}
                    style={{
                      ...(virtualRow ? { transform: `translateY(${virtualRow.start}px)` } : {}),
                      minWidth: `${table.getTotalSize()}px`,
                    }}
                  >
                    {startPinnedCells.map((cell) => {
                      const colIdx = currentColIdx++;
                      const canSort = cell.column.getCanSort();
                      const canFilter = cell.column.getCanFilter();
                      const wrapText = cell.column.columnDef.meta?.wrapText ?? false;

                      return (
                        <TableCell
                          key={cell.id}
                          cell={cell}
                          rowIdx={rowIdx}
                          colIdx={colIdx}
                          canSort={canSort}
                          canFilter={canFilter}
                          wrapText={wrapText}
                          pinned={colIdx < pinnedCount}
                          handleGridKeyDown={handleGridKeyDown}
                        />
                      );
                    })}

                    {virtualPaddingLeft ? (
                      <td style={{ display: 'flex', width: virtualPaddingLeft }} />
                    ) : null}

                    {centerCellsToRender.map((cell) => {
                      const colIdx = currentColIdx++;
                      const canSort = cell.column.getCanSort();
                      const canFilter = cell.column.getCanFilter();
                      const wrapText = cell.column.columnDef.meta?.wrapText ?? false;

                      return (
                        <TableCell
                          key={cell.id}
                          cell={cell}
                          rowIdx={rowIdx}
                          colIdx={colIdx}
                          canSort={canSort}
                          canFilter={canFilter}
                          wrapText={wrapText}
                          handleGridKeyDown={handleGridKeyDown}
                        />
                      );
                    })}

                    {virtualPaddingRight ? (
                      <td style={{ display: 'flex', width: virtualPaddingRight }} />
                    ) : null}

                    {/* Filler to span remaining width */}
                    <td
                      tabIndex={-1}
                      className="d-flex flex-grow-1 p-0"
                      style={{ minWidth: 0 }}
                      aria-hidden="true"
                    />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {table.getVisibleLeafColumns().length === 0 || displayedCount === 0 ? (
        <div>
          <div
            className="d-flex flex-column justify-content-center align-items-center p-4"
            style={{
              ...(virtualized
                ? { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }
                : {}),
              // Allow pointer events (e.g. scrolling) to reach the underlying table.
              pointerEvents: 'none',
            }}
            role="status"
            aria-live="polite"
          >
            <div
              className="col-lg-6"
              style={{
                // Allow selecting and interacting with the empty state content.
                pointerEvents: 'auto',
              }}
            >
              {table.getVisibleLeafColumns().length === 0 ? (
                <TanstackTableEmptyState iconName="bi-eye-slash">
                  No columns selected. Use the View menu to show columns.
                </TanstackTableEmptyState>
              ) : displayedCount === 0 ? (
                totalCount > 0 ? (
                  noResultsState
                ) : (
                  emptyState
                )
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface TanstackTableSearchHandle {
  setSearch: (value: string) => void;
}

/**
 * A generic component that wraps the TanstackTable component in a card.
 * @param params
 * @param params.table - The table model
 * @param params.title - The title of the card
 * @param params.className - The class name to apply to the card
 * @param params.style - The style to apply to the card
 * @param params.singularLabel - The singular label for a single row in the table, e.g. "student"
 * @param params.pluralLabel - The plural label for multiple rows in the table, e.g. "students"
 * @param params.headerTitle - Optional content to display in the header in place of the title.
 * @param params.headerButtons - The buttons to display in the header
 * @param params.headerClassName - The classes for the card header.
 * @param params.columnManager - Optional configuration for the column manager. See {@link ColumnManager} for more details.
 * @param params.columnManager.buttons - The buttons to display next to the column manager (View button)
 * @param params.columnManager.topContent - Optional content to display at the top of the column manager (View) dropdown menu
 * @param params.viewPreferences - Optional default view controls from useTableViewPreferences.
 * @param params.globalFilter - Configuration for the global filter
 * @param params.globalFilter.id - Optional ID for the search input
 * @param params.globalFilter.placeholder - Placeholder text for the search input
 * @param params.globalFilter.debounceMs - Delay before applying the search (defaults to 150 ms). Use zero to apply immediately.
 * @param params.globalFilter.searchRef - Optional handle for page actions that set the search text and apply it immediately.
 * @param params.tableOptions - Specific options for the table. See {@link TanstackTableProps} for more details.
 * @param params.downloadButtonOptions - Specific options for the download button. See {@link TanstackTableDownloadButtonOptions} for more details.
 * @param params.statusContent - Optional content to replace the default "Showing X of Y" status text.
 * @param params.toolbarContent - Optional content that replaces the default toolbar.
 * @param params.activeColumnFilters - Labels by column ID for individually removable filters. Omit labels for inactive filters that retain a default value. Also shows the active search as a removable filter.
 * @param params.onResetAllFilters - Optional callback to clear column filters when the user clears all shown filters.
 * @param params.onResetColumnFilters - Callback that if provided, adds a clear filters control.
 */
export function TanstackTableCard<RowDataModel extends RowData>({
  table,
  title,
  singularLabel,
  pluralLabel,
  headerTitle,
  headerButtons,
  headerClassName = 'bg-primary text-white',
  columnManager,
  viewPreferences,
  globalFilter,
  tableOptions,
  downloadButtonOptions,
  statusContent,
  toolbarContent,
  activeColumnFilters,
  onResetAllFilters,
  onResetColumnFilters,
  className,
  ...divProps
}: {
  table: TanstackTableInstance<RowDataModel>;
  title: string;
  singularLabel: string;
  pluralLabel: string;
  headerTitle?: ReactNode;
  headerButtons?: ReactNode;
  headerClassName?: string;
  columnManager?: {
    buttons?: ReactNode;
    topContent?: ReactNode;
  };
  viewPreferences?: TableViewCardOptions;
  globalFilter: {
    id?: string;
    placeholder: string;
    debounceMs?: number;
    searchRef?: Ref<TanstackTableSearchHandle>;
  };
  tableOptions: Partial<Omit<TanstackTableProps<RowDataModel>, 'table' | 'onAutoSize'>>;
  downloadButtonOptions?: TanstackTableDownloadButtonOptions<RowDataModel> & {
    pluralLabel?: string;
    singularLabel?: string;
  };
  statusContent?: ReactNode;
  toolbarContent?: ReactNode;
  activeColumnFilters?: Readonly<Record<string, string>>;
  onResetAllFilters?: () => void;
  onResetColumnFilters?: () => void;
} & Omit<ComponentProps<'div'>, 'class'>) {
  const searchInputRef = useRef<HTMLInputElement>(null);

  const debounceMs = globalFilter.debounceMs ?? 150;
  const [inputValue, setInputValue] = useState(() => (table.state.globalFilter as string) ?? '');
  const debouncedSetFilter = useDebouncedCallback((value: string) => {
    table.setGlobalFilter(value);
  }, debounceMs);

  const setSearch = useCallback(
    (value: string) => {
      debouncedSetFilter.cancel();
      setInputValue(value);
      table.setGlobalFilter(value);
    },
    [debouncedSetFilter, table],
  );
  useImperativeHandle(globalFilter.searchRef, () => ({ setSearch }), [setSearch]);

  // Keep Cmd/Ctrl+F consistent across table modes by focusing table search first.
  // When search is already focused, let the browser handle it so a second press opens native find.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'f'
      ) {
        return;
      }

      const searchInput = searchInputRef.current;
      if (!searchInput || searchInput === document.activeElement) return;
      if (document.querySelector('dialog:modal, [aria-modal="true"]:not([aria-hidden="true"])')) {
        return;
      }

      searchInput.focus();
      if (searchInput === document.activeElement) event.preventDefault();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const displayedCount = table.getRowModel().rows.length;
  const totalCount = table.getCoreRowModel().rows.length;
  const shownColumnFilters = table.state.columnFilters.flatMap(({ id }) => {
    const label = activeColumnFilters?.[id];
    return label ? [{ id, label }] : [];
  });

  return (
    <div className={clsx('card d-flex flex-column', className)} {...divProps}>
      <div className={clsx('card-header', headerClassName)}>
        <div className="d-flex align-items-center justify-content-between gap-2">
          <div className="tanstack-table-card-title">{headerTitle ?? title}</div>
          <div className="d-flex gap-2">
            {headerButtons}

            {downloadButtonOptions && (
              <TanstackTableDownloadButton
                table={table}
                pluralLabel={pluralLabel}
                singularLabel={singularLabel}
                {...downloadButtonOptions}
              />
            )}
          </div>
        </div>
      </div>
      <div className="card-body d-flex flex-row flex-wrap flex-grow-0 align-items-center gap-2">
        {toolbarContent ?? (
          <>
            <div className="position-relative w-100" style={{ maxWidth: 'min(400px, 100%)' }}>
              <input
                ref={searchInputRef}
                id={globalFilter.id}
                type="text"
                className="form-control pl-ui-tanstack-table-search-input pl-ui-tanstack-table-focusable-shadow"
                aria-label={globalFilter.placeholder}
                placeholder={globalFilter.placeholder}
                value={inputValue}
                autoComplete="off"
                onInput={(e) => {
                  const value = e.currentTarget.value;
                  if (debounceMs > 0) {
                    setInputValue(value);
                    debouncedSetFilter(value);
                  } else {
                    setSearch(value);
                  }
                }}
              />
              {inputValue && (
                <OverlayTrigger overlay={<Tooltip>Clear search</Tooltip>}>
                  <button
                    type="button"
                    className="btn btn-floating-icon"
                    aria-label="Clear search"
                    onClick={() => setSearch('')}
                  >
                    <i className="bi bi-x-circle-fill" aria-hidden="true" />
                  </button>
                </OverlayTrigger>
              )}
            </div>
            <div className="d-flex flex-wrap flex-row align-items-center gap-2">
              {viewPreferences ? (
                <TableViewControls
                  table={table}
                  preferences={viewPreferences}
                  topContent={columnManager?.topContent}
                  searchRef={searchInputRef}
                  hasSearch={!!inputValue.trim()}
                  hasFilters={
                    viewPreferences.hasActiveColumnFilters ??
                    (activeColumnFilters ? shownColumnFilters.length > 0 : !!onResetColumnFilters)
                  }
                />
              ) : (
                <ColumnManager table={table} topContent={columnManager?.topContent} />
              )}
              {columnManager?.buttons}
            </div>
            {activeColumnFilters && (inputValue || shownColumnFilters.length > 0) && (
              <div
                role="group"
                aria-label="Active filters"
                className="d-flex flex-wrap align-items-center gap-2"
              >
                {inputValue && (
                  <button
                    type="button"
                    className="badge rounded-pill border-0 bg-body-secondary text-body p-2"
                    aria-label="Remove search filter"
                    onClick={() => setSearch('')}
                  >
                    Search: "{inputValue}" <i className="bi bi-x ms-1" aria-hidden="true" />
                  </button>
                )}
                {shownColumnFilters.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    className="badge rounded-pill border-0 bg-body-secondary text-body p-2"
                    aria-label={`Remove ${label} filter`}
                    onClick={() => table.getColumn(id)?.setFilterValue(undefined)}
                  >
                    {label} <i className="bi bi-x" aria-hidden="true" />
                  </button>
                ))}
                {onResetAllFilters && (
                  <button
                    type="button"
                    className="btn btn-link p-0"
                    onClick={() => {
                      setSearch('');
                      onResetAllFilters();
                    }}
                  >
                    Clear all
                  </button>
                )}
              </div>
            )}
            <div className="ms-auto d-flex align-items-center gap-1 text-muted text-nowrap">
              {onResetColumnFilters && (
                <OverlayTrigger overlay={<Tooltip>Clear filters</Tooltip>}>
                  <button
                    type="button"
                    className="btn btn-link btn-sm text-muted p-0"
                    aria-label="Clear filters"
                    onClick={onResetColumnFilters}
                  >
                    <i className="bi bi-x-circle" aria-hidden="true" />
                  </button>
                </OverlayTrigger>
              )}
              {statusContent ?? (
                <>
                  Showing {displayedCount} of {totalCount}{' '}
                  {totalCount === 1 ? singularLabel : pluralLabel}
                </>
              )}
            </div>
          </>
        )}
      </div>
      <div className="tanstack-table-card-body flex-grow-1">
        <TanstackTable
          table={table}
          title={title}
          {...tableOptions}
          onAutoSize={viewPreferences?.onAutoSize}
        />
      </div>
    </div>
  );
}

export function TanstackTableEmptyState({
  iconName,
  children,
}: {
  iconName: `bi-${string}`;
  children: ReactNode;
}) {
  return (
    <div className="d-flex flex-column justify-content-center align-items-center text-muted">
      <i className={clsx('bi', iconName, 'display-4 mb-2')} aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}
