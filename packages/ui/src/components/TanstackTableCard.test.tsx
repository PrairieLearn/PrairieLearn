// @vitest-environment jsdom

import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type TanstackTableColumnDef,
  createTanstackTableColumnHelper,
  useTanstackTable,
} from '../tanstack-table.js';

import { TanstackTableCard } from './TanstackTable.js';

const rows = [{ name: 'Row' }];
const columns: TanstackTableColumnDef<{ name: string }>[] = [
  createTanstackTableColumnHelper<{ name: string }>().accessor('name', {}),
];

function ControlledCard({
  appliedSearch,
  onSearchChange,
  onResetAllFilters,
}: {
  appliedSearch: string;
  onSearchChange: (value: string) => void;
  onResetAllFilters: () => void;
}) {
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
      globalFilter={{ placeholder: 'Search rows' }}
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

  async function renderCard(appliedSearch = '') {
    await act(async () => {
      root.render(
        <ControlledCard
          appliedSearch={appliedSearch}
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
    await renderCard();
    await typeSearch('a');
    await finishDebounce();
    await typeSearch('ab');

    await act(async () => {
      const activeFilters = container.querySelector('[aria-label="Active filters"]')!;
      const clearAll = Array.from(activeFilters.querySelectorAll('button')).find(
        (button) => button.textContent === 'Clear all',
      )!;
      clearAll.click();
    });
    await renderCard('a');
    expect(search().value).toBe('');

    await renderCard();
    await finishDebounce();

    expect(search().value).toBe('');
    expect(onSearchChange.mock.calls).toEqual([['a'], ['']]);
    expect(onResetAllFilters).toHaveBeenCalledTimes(1);
  });

  it('uses a search that was changed outside of the card instead of a pending draft', async () => {
    await renderCard();
    await typeSearch('ab');
    await renderCard('external');
    await finishDebounce();

    expect(search().value).toBe('external');
    expect(onSearchChange).not.toHaveBeenCalled();
  });
});
