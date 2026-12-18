import type { ColumnVisibilityState } from '@tanstack/react-table';
import { useQueryState } from 'nuqs';
import { useMemo } from 'react';

import { parseAsColumnVisibilityStateWithColumns } from '../components/nuqs.js';

/**
 * Hook that provides column visibility state persisted to the URL query string.
 * Returns values ready to spread into `useTanstackTable`'s `state`, `initialState`,
 * and `onColumnVisibilityChange`.
 *
 * @param allColumnIds - Array of all hideable column IDs
 * @param options - Optional configuration
 * @param options.defaultHidden - Column IDs that should be hidden by default
 * @param options.defaultVisibility - Overrides for individual columns when the URL parameter is absent
 * @param options.emptyValue - Which hideable columns to show for an explicitly empty parameter (defaults to `'all'`)
 * @param options.paramName - URL query parameter name (defaults to `'columns'`)
 */
export function useColumnVisibilityQueryState(
  allColumnIds: string[],
  options?: {
    defaultHidden?: string[];
    defaultVisibility?: ColumnVisibilityState;
    emptyValue?: 'all' | 'none';
    paramName?: string;
  },
) {
  const hiddenSet = useMemo(() => new Set(options?.defaultHidden), [options?.defaultHidden]);
  const defaultVisibility = options?.defaultVisibility;
  const defaultColumnVisibility = useMemo<ColumnVisibilityState>(
    () =>
      Object.fromEntries(
        allColumnIds.map((id) => [id, defaultVisibility?.[id] ?? !hiddenSet.has(id)]),
      ),
    [allColumnIds, defaultVisibility, hiddenSet],
  );
  const [columnVisibility, setColumnVisibility] = useQueryState(
    options?.paramName ?? 'columns',
    parseAsColumnVisibilityStateWithColumns(
      allColumnIds,
      undefined,
      options?.emptyValue,
    ).withDefault(defaultColumnVisibility),
  );

  return { columnVisibility, setColumnVisibility, defaultColumnVisibility };
}
