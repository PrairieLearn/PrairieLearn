// @vitest-environment jsdom

import { act, useRef } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type TanstackTableColumnDef,
  createTanstackTableColumnHelper,
  useTanstackTable,
} from '../tanstack-table.js';

import { TanstackTableCard, type TanstackTableSearchHandle } from './TanstackTable.js';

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

describe('TanstackTableCard search', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onSearchChange = vi.fn();
  const onResetAllFilters = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class implements ResizeObserver {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    onSearchChange.mockClear();
    onResetAllFilters.mockClear();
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

  function search() {
    return container.querySelector<HTMLInputElement>('input[aria-label="Search rows"]')!;
  }

  async function typeSearch(value: string) {
    await act(async () => {
      search().value = value;
      search().dispatchEvent(new Event('input', { bubbles: true }));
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
    await act(async () => {
      const restore = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Restore saved search',
      )!;
      restore.click();
    });
    expect(search().value).toBe('data');
    expect(container.querySelector('[aria-label="Remove search filter"]')?.textContent).toContain(
      'data',
    );
    await finishDebounce();
    expect(onSearchChange.mock.calls).toEqual([['data'], [''], ['data']]);
  });
});
