// @vitest-environment jsdom

import { act, useRef, useState } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildColumnFiltersResult } from '../hooks/use-column-filters.js';
import { useTableViewPreferences } from '../hooks/use-table-view-preferences.js';
import type { TableViewPreferences } from '../table-view-preferences.js';
import {
  type TanstackTableColumnDef,
  createTanstackTableColumnHelper,
  useTanstackTable,
} from '../tanstack-table.js';

import { TanstackTableCard, type TanstackTableSearchHandle } from './TanstackTable.js';
import { parseAsMultiSelectFilter } from './nuqs.js';

const rows = [{ name: 'Row' }];
const columns: TanstackTableColumnDef<{ name: string }>[] = [
  createTanstackTableColumnHelper<{ name: string }>().accessor('name', {}),
];

function ControlledCard({
  appliedSearch,
  debounceMs,
  onSearchChange,
  onResetAllFilters,
}: {
  appliedSearch: string;
  debounceMs?: number;
  onSearchChange: (value: string) => void;
  onResetAllFilters: () => void;
}) {
  const searchRef = useRef<TanstackTableSearchHandle>(null);
  const table = useTanstackTable({
    data: rows,
    columns,
    state: { globalFilter: appliedSearch },
    onGlobalFilterChange: onSearchChange,
  });
  return (
    <TanstackTableCard
      table={table}
      title="Rows"
      singularLabel="row"
      pluralLabel="rows"
      globalFilter={{ placeholder: 'Search rows', debounceMs, searchRef }}
      headerButtons={
        <button type="button" onClick={() => searchRef.current!.setSearch('data')}>
          Restore saved search
        </button>
      }
      activeColumnFilters={{}}
      tableOptions={{ virtualized: false }}
      onResetAllFilters={onResetAllFilters}
    />
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent.trim() === label,
  );
}

async function click(label: string) {
  await act(async () => button(label)!.click());
}

function search() {
  return container.querySelector<HTMLInputElement>('input[aria-label="Search rows"]')!;
}

async function typeSearch(value: string) {
  await act(async () => {
    search().value = value;
    search().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('TanstackTableCard search', () => {
  const onSearchChange = vi.fn();
  const onResetAllFilters = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onSearchChange.mockClear();
    onResetAllFilters.mockClear();
  });

  async function renderCard(appliedSearch = '', debounceMs?: number) {
    await act(async () => {
      root.render(
        <ControlledCard
          appliedSearch={appliedSearch}
          debounceMs={debounceMs}
          onSearchChange={onSearchChange}
          onResetAllFilters={onResetAllFilters}
        />,
      );
    });
  }

  async function finishDebounce() {
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
  }

  async function clearAll() {
    await act(async () => {
      const activeFilters = container.querySelector('[aria-label="Active filters"]')!;
      const clearAll = Array.from(activeFilters.querySelectorAll('button')).find(
        (button) => button.textContent === 'Clear all',
      )!;
      clearAll.click();
    });
  }

  it('keeps a newer search when the caller applies an earlier submission', async () => {
    await renderCard();
    await typeSearch('a');
    await finishDebounce();
    expect(onSearchChange).toHaveBeenCalledExactlyOnceWith('a');

    await typeSearch('ab');
    await renderCard('a');
    expect(search().value).toBe('ab');

    await finishDebounce();
    expect(onSearchChange.mock.calls).toEqual([['a'], ['ab']]);
  });

  it('cancels the pending search when clearing all filters', async () => {
    await renderCard('a');
    await typeSearch('ab');

    await clearAll();
    expect(search().value).toBe('');

    await renderCard();
    await finishDebounce();

    expect(search().value).toBe('');
    expect(onSearchChange).toHaveBeenCalledExactlyOnceWith('');
    expect(onResetAllFilters).toHaveBeenCalledTimes(1);
  });

  it('submits each keystroke immediately while the caller is still applying an earlier search', async () => {
    await renderCard('', 0);
    await typeSearch('d');
    expect(search().value).toBe('d');
    expect(onSearchChange).toHaveBeenCalledExactlyOnceWith('d');

    await typeSearch('da');
    await renderCard('d', 0);
    expect(search().value).toBe('da');
    expect(onSearchChange.mock.calls).toEqual([['d'], ['da']]);
  });

  it('keeps typing after Clear all when earlier table updates arrive', async () => {
    await renderCard();
    await typeSearch('bio');
    await finishDebounce();
    await clearAll();
    await typeSearch('chem');

    await renderCard('bio');
    expect(search().value).toBe('chem');
    await renderCard('');
    expect(search().value).toBe('chem');

    await finishDebounce();
    expect(onSearchChange.mock.calls).toEqual([['bio'], [''], ['chem']]);
  });

  it('restores a cleared search only when the page explicitly requests it', async () => {
    await renderCard();
    await typeSearch('data');
    await finishDebounce();
    await clearAll();
    expect(search().value).toBe('');

    await renderCard('data');
    expect(search().value).toBe('');
    expect(container.querySelector('[aria-label="Remove search filter"]')).toBeNull();

    await typeSearch('other');
    await click('Restore saved search');
    expect(search().value).toBe('data');
    expect(container.querySelector('[aria-label="Remove search filter"]')?.textContent).toContain(
      'data',
    );
    await finishDebounce();
    expect(onSearchChange.mock.calls).toEqual([['data'], [''], ['data']]);
  });
});

const viewColumns = [
  ...columns,
  createTanstackTableColumnHelper<{ name: string }>().display({ id: 'notes', header: 'Notes' }),
];

function PreferencesCard({
  widthsOnly = false,
  filter = '',
  descending = false,
  hasActiveColumnFilters,
  onSave,
  onDelete,
}: {
  widthsOnly?: boolean;
  filter?: string;
  descending?: boolean;
  hasActiveColumnFilters?: boolean;
  onSave?: (view: TableViewPreferences) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [savedView, setSavedView] = useState<TableViewPreferences | null>(null);
  const parser = parseAsMultiSelectFilter();
  const { columnFilters, onResetColumnFilters } = buildColumnFiltersResult(
    { name: { parser, defaultValue: parser.parse('') } },
    { name: parser.parse(filter) },
    vi.fn(),
  );
  const view = useTableViewPreferences({
    columns: viewColumns,
    defaultSorting: [{ id: 'name', desc: false }],
    hasActiveColumnFilters,
    enableHiding: !widthsOnly,
    enableColumnPinning: !widthsOnly,
    savedView,
    onSave: async (value) => {
      await onSave?.(value);
      setSavedView(value);
    },
    onDelete: async () => {
      await onDelete?.();
      setSavedView(null);
    },
  });
  const [columnVisibility, setColumnVisibility] = useState(
    view.tableOptions.initialState.columnVisibility,
  );
  const table = useTanstackTable({
    data: rows,
    ...view.tableOptions,
    state: { columnVisibility, columnFilters, sorting: [{ id: 'name', desc: descending }] },
    manualFiltering: true,
    onColumnVisibilityChange: setColumnVisibility,
  });
  return (
    <TanstackTableCard
      table={table}
      title="Rows"
      singularLabel="row"
      pluralLabel="rows"
      globalFilter={{ placeholder: 'Search rows', debounceMs: 0 }}
      tableOptions={{ virtualized: false }}
      viewPreferences={view.cardOptions}
      onResetColumnFilters={onResetColumnFilters}
    />
  );
}

describe('TanstackTableCard view preferences', () => {
  function resizeHandle() {
    return container.querySelector('[role="separator"][aria-valuenow]')!;
  }

  async function resize(key: string) {
    await act(async () => {
      resizeHandle().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  }

  it('keeps the original View menu when preferences are omitted', async () => {
    await act(async () => {
      root.render(
        <ControlledCard appliedSearch="" onSearchChange={vi.fn()} onResetAllFilters={vi.fn()} />,
      );
    });
    await click('View');
    expect(button('Save as default')).toBeUndefined();
    expect(button('Restore original layout')).toBeUndefined();
    expect(container.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it('omits default filters and sorting from the save dialog', async () => {
    await act(async () => root.render(<PreferencesCard />));
    await resize('ArrowRight');
    await click('View');
    await click('Save as default');
    expect(document.querySelector('[role="dialog"] small')).toBeNull();
  });

  it('warns about changed filters and sorting without saving them', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(<PreferencesCard filter="Row" descending onSave={onSave} />));
    expect(button('View')!.hasAttribute('aria-describedby')).toBe(false);
    await resize('ArrowRight');
    await click('View');
    await click('Save as default');
    expect(document.querySelector('[role="dialog"] small')!.textContent).toBe(
      'Your filters and sorting won’t be saved.',
    );
    await click('Save');
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      columnVisibility: {},
      columnSizing: { name: Number(resizeHandle().getAttribute('aria-valuenow')) },
      columnPinning: { start: [], end: [] },
    });
  });

  it('accepts an active filter indicator from a custom toolbar', async () => {
    await act(async () => root.render(<PreferencesCard hasActiveColumnFilters />));
    await resize('ArrowRight');
    await click('View');
    await click('Save as default');
    expect(document.querySelector('[role="dialog"] small')!.textContent).toBe(
      'Your filters won’t be saved.',
    );
  });

  it.each([
    {
      effect: 'keeps a default selection pin without saved views',
      saved: false,
      remaining: 'select',
    },
    { effect: 'releases a selection pin added by a saved view', saved: true, remaining: '' },
  ])('unfreezing Name $effect', async ({ saved, remaining }) => {
    const helper = createTanstackTableColumnHelper<{ name: string }>();
    const pinnedColumns = helper.columns([
      helper.display({ id: 'select', enableHiding: false, enablePinning: false }),
      helper.accessor('name', { header: 'Name' }),
    ]);
    function PinnedCard() {
      const view = useTableViewPreferences({
        columns: pinnedColumns,
        savedView: {
          columnVisibility: {},
          columnSizing: {},
          columnPinning: { start: ['name'], end: [] },
        },
        onSave: vi.fn(),
        onDelete: vi.fn(),
      });
      const table = useTanstackTable({
        data: rows,
        columns: pinnedColumns,
        initialState: saved
          ? view.tableOptions.initialState
          : { columnPinning: { start: ['select', 'name'], end: [] } },
      });
      return (
        <TanstackTableCard
          table={table}
          title="Rows"
          singularLabel="row"
          pluralLabel="rows"
          globalFilter={{ placeholder: 'Search rows' }}
          tableOptions={{ virtualized: false }}
          statusContent={<output>{table.state.columnPinning.start.join(',')}</output>}
          viewPreferences={saved ? view.cardOptions : undefined}
        />
      );
    }

    await act(async () => root.render(<PinnedCard />));
    expect(container.querySelector('output')!.textContent).toBe('select,name');
    await click('View');
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[aria-label="Unfreeze 'Name' column"]`)!.click();
    });
    expect(container.querySelector('output')!.textContent).toBe(remaining);
  });

  it('saves only the layout and restores the updated default until removal succeeds', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi
      .fn()
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue(undefined);
    await act(async () => root.render(<PreferencesCard onSave={onSave} onDelete={onDelete} />));
    const originalWidth = resizeHandle().getAttribute('aria-valuenow');
    await typeSearch('Row');
    expect(button('View')!.hasAttribute('aria-describedby')).toBe(false);
    await click('View');
    expect(button('Save as default')).toBeUndefined();
    expect(button('Restore original layout')).toBeUndefined();
    await act(async () => {
      container.querySelector<HTMLInputElement>(`[aria-label="Hide 'Notes' column"]`)!.click();
    });
    const descriptionId = button('View')!.getAttribute('aria-describedby')!;
    expect(document.getElementById(descriptionId)!.textContent).toBe('Unsaved view changes');
    await click('Save as default');
    expect(button('View')!.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'Your search won’t be saved.',
    );
    await click('Save');
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      columnVisibility: { notes: false },
      columnSizing: {},
      columnPinning: { start: [], end: [] },
    });
    expect(button('View')!.hasAttribute('aria-describedby')).toBe(false);

    await resize('ArrowRight');
    const savedWidth = resizeHandle().getAttribute('aria-valuenow');
    expect(savedWidth).not.toBe(originalWidth);
    await click('View');
    expect(button('Restore original layout')).toBeDefined();
    await click('Save as default');
    await click('Update');

    await resize('Home');
    await click('View');
    await click('Discard changes');
    expect(resizeHandle().getAttribute('aria-valuenow')).toBe(savedWidth);
    expect(container.querySelector('thead')!.textContent).not.toContain('Notes');

    await click('View');
    expect(button('Save as default')).toBeUndefined();
    expect(button('Discard changes')).toBeUndefined();
    await click('Restore original layout');
    await click('Restore');
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
    expect(resizeHandle().getAttribute('aria-valuenow')).toBe(savedWidth);
    await click('Restore');
    expect(resizeHandle().getAttribute('aria-valuenow')).toBe(originalWidth);
    expect(container.querySelector('thead')!.textContent).toContain('Notes');
    expect(search().value).toBe('Row');
    await click('View');
    expect(button('Save as default')).toBeUndefined();
    expect(button('Restore original layout')).toBeUndefined();
  });

  it('can reset a keyboard resize even when hiding and freezing are disabled', async () => {
    await act(async () => root.render(<PreferencesCard widthsOnly />));
    const originalWidth = resizeHandle().getAttribute('aria-valuenow');
    await resize('ArrowRight');
    await click('View');
    expect(button('Save as default')!.disabled).toBe(false);
    await click('Discard changes');
    expect(resizeHandle().getAttribute('aria-valuenow')).toBe(originalWidth);
    expect(button('View')).toBeUndefined();
  });

  it('keeps the View menu available to remove a saved width on a resize-only table', async () => {
    await act(async () => root.render(<PreferencesCard widthsOnly />));
    await resize('ArrowRight');
    await click('View');
    await click('Save as default');
    await click('Save');
    await click('View');
    expect(button('Save as default')).toBeUndefined();
    await click('Restore original layout');
    await click('Restore');
    expect(button('View')).toBeUndefined();
  });

  it('prevents duplicate saves while pending and keeps a failed save open for retry', async () => {
    let rejectSave!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      rejectSave = reject;
    });
    const onSave = vi
      .fn<(view: TableViewPreferences) => Promise<void>>()
      .mockReturnValueOnce(pending)
      .mockResolvedValue(undefined);
    await act(async () => root.render(<PreferencesCard onSave={onSave} />));
    await resize('ArrowRight');
    await click('View');
    await click('Save as default');
    const save = button('Save')!;
    await act(async () => save.click());
    expect(save.disabled).toBe(true);
    await act(async () => rejectSave(new Error('Offline')));
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
    await click('Save');
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave.mock.calls[1]).toEqual(onSave.mock.calls[0]);
    expect(button('Save as default')).toBeUndefined();
  });
});
